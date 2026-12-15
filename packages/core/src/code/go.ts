// Go at the code level: a syntax-only reader of one package (every `.go` file of a directory) that
// produces the same ModuleFacts as the TypeScript extractor, so graph building is shared. No parser
// dependency: a tokenizer plus bracket matching finds declarations, imports and call sites.
//
// A Go package spans files, which the per-file model expresses with synthetic facts: each file
// "imports" the exported names its siblings declare (`./<sibling>.go`) and re-exports every sibling
// (`export *`), so an import of the package resolves to any of its files and still finds every piece.
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { CodePiece } from '../schema.js';
import type { CallSite, ImportFact, ModuleFacts, TargetHint } from './extract.js';

type Tok = { t: string; kind: 'id' | 'lit' | 'op'; nl: boolean /* a newline precedes it */ };
type Vars = Map<string, string | undefined>; // local name -> type name (`T` or `pkg.T`), undefined = unknown
type RawHint = TargetHint | { ref: 'field'; type: string; field: string; member: string };
// `ifType`: a composite literal `X{}` counts only if X turns out to be a package-level type.
type RawSite = { from: string; kind: CallSite['kind']; target: RawHint; ifType?: string };
type GoFile = {
  path: string;
  errors: number;
  imports: Map<string, string>; // local package name -> import path
  decls: { name: string; kind: CodePiece['kind'] }[];
  fields: Map<string, Vars>; // struct -> field -> type
  methods: { type: string; name: string }[];
  sites: RawSite[];
};

const KEYWORDS = new Set('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var'.split(' '));
// Builtin functions and predeclared types: a call to one (or a conversion) is not an edge.
const BUILTINS = new Set(
  'append cap clear close complex copy delete imag len make max min new panic print println real recover any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr'.split(' '),
);
const HEADS = new Set(['if', 'for', 'switch', 'select']);
const CLOSE: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const UNKNOWN: TargetHint = { ref: 'unknown' };
const exported = (name: string) => /^\p{Lu}/u.test(name);

const ID = /[\p{L}_][\p{L}\p{N}_]*/uy;
const NUM = /\.?\d(?:[eEpP][+-]|[\w.])*/y;

export function tokenize(text: string): { toks: Tok[]; errors: number } {
  const toks: Tok[] = [];
  let errors = 0;
  let nl = false;
  const push = (t: string, kind: Tok['kind']) => {
    toks.push({ t, kind, nl });
    nl = false;
  };
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === '\n') (nl = true), i++;
    else if (/\s/.test(c)) i++;
    else if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
    }
    else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return { toks, errors: errors + 1 };
      if (text.slice(i, end).includes('\n')) nl = true;
      i = end + 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      if (text[j] !== c) errors++;
      push(text.slice(i, j + 1), 'lit');
      i = j + 1;
    } else if (c === '`') {
      const end = text.indexOf('`', i + 1);
      if (end < 0) return { toks, errors: errors + 1 };
      push(text.slice(i, end + 1), 'lit');
      i = end + 1;
    } else {
      ID.lastIndex = NUM.lastIndex = i;
      const id = ID.exec(text);
      const num = id ? null : NUM.exec(text);
      const op = text.startsWith(':=', i) ? ':=' : text.startsWith('...', i) ? '...' : c;
      const tok = id?.[0] ?? num?.[0] ?? op;
      push(tok, id ? 'id' : num ? 'lit' : 'op');
      i += tok.length;
    }
  }
  // Unbalanced brackets: one parse error; the bracket matching below stops at the end either way.
  const stack: string[] = [];
  for (const { t, kind } of toks) {
    if (kind !== 'op') continue;
    if (t in CLOSE) stack.push(CLOSE[t]);
    else if ((t === ')' || t === ']' || t === '}') && stack.pop() !== t) return { toks, errors: errors + 1 };
  }
  return { toks, errors: errors + (stack.length ? 1 : 0) };
}

const isOp = (tok: Tok | undefined, t: string) => tok?.kind === 'op' && tok.t === t;
/** Index just past the bracket group opened at `i`. */
function skipGroup(toks: Tok[], i: number): number {
  let depth = 0;
  for (let j = i; j < toks.length; j++) {
    if (toks[j].kind !== 'op') continue;
    if (toks[j].t in CLOSE) depth++;
    else if (')]}'.includes(toks[j].t) && --depth === 0) return j + 1;
  }
  return toks.length;
}
// Go's semicolon insertion: a newline ends a statement after an identifier, literal or closing bracket.
const endsBefore = (toks: Tok[], j: number) => toks[j].nl && j > 0 && (toks[j - 1].kind !== 'op' || ')]}'.includes(toks[j - 1].t));
/** End of the statement starting at `i` (exclusive), within [i, limit). */
function stmtEnd(toks: Tok[], i: number, limit: number): number {
  let depth = 0;
  for (let j = i; j < limit; j++) {
    const { t, kind } = toks[j];
    if (j > i && depth === 0 && ((kind === 'op' && t === ';') || endsBefore(toks, j))) return j;
    if (kind !== 'op') continue;
    if (t in CLOSE) depth++;
    else if (')]}'.includes(t) && depth-- === 0) return j;
  }
  return limit;
}
function statements(toks: Tok[], a: number, b: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = a; i < b; ) {
    if (isOp(toks[i], ';')) {
      i++;
      continue;
    }
    const end = Math.max(stmtEnd(toks, i, b), i + 1);
    out.push([i, end]);
    i = end;
  }
  return out;
}
/** `kw (spec; spec)` or `kw spec`: the specs of a declaration statement [a, b). */
function specs(toks: Tok[], a: number, b: number): [number, number][] {
  return isOp(toks[a + 1], '(') ? statements(toks, a + 2, skipGroup(toks, a + 1) - 1) : [[a + 1, b]];
}
/** Splits [a, b) at top-level commas. */
function commaList(toks: Tok[], a: number, b: number): Tok[][] {
  const out: Tok[][] = [[]];
  for (let j = a; j < b; j++) {
    if (isOp(toks[j], ',')) out.push([]);
    else if (toks[j].kind === 'op' && toks[j].t in CLOSE) {
      const end = Math.min(skipGroup(toks, j), b);
      out[out.length - 1].push(...toks.slice(j, end));
      j = end - 1;
    } else out[out.length - 1].push(toks[j]);
  }
  return out.filter((e) => e.length);
}

/** The type a type expression names: `T`, `*T`, `pkg.T`, `T[K]`; anything else (maps, funcs, builtins) none. */
function typeName(ts: Tok[]): string | undefined {
  let k = 0;
  while (isOp(ts[k], '*') || isOp(ts[k], '...')) k++;
  if (ts[k]?.kind !== 'id' || KEYWORDS.has(ts[k].t)) return undefined;
  let name = ts[k].t;
  let e = k + 1;
  if (isOp(ts[e], '.') && ts[e + 1]?.kind === 'id') (name += `.${ts[e + 1].t}`), (e += 2);
  if (isOp(ts[e], '[')) e = skipGroup(ts, e);
  return e === ts.length && !BUILTINS.has(name) ? name : undefined;
}
/** The type `T{...}`, `&T{...}` or `pkg.T{...}` at `i` builds, if that is what is there. */
function literalType(toks: Tok[], i: number): string | undefined {
  if (isOp(toks[i], '&')) i++;
  if (toks[i]?.kind !== 'id' || KEYWORDS.has(toks[i].t)) return undefined;
  let name = toks[i].t;
  let e = i + 1;
  if (isOp(toks[e], '.') && toks[e + 1]?.kind === 'id') (name += `.${toks[e + 1].t}`), (e += 2);
  if (isOp(toks[e], '[')) e = skipGroup(toks, e);
  return isOp(toks[e], '{') ? name : undefined;
}

function declare(vars: Vars, name: string, type: string | undefined): void {
  if (name === '_') return;
  vars.set(name, vars.has(name) && vars.get(name) !== type ? undefined : type);
}
/** Declares a parameter list's names (`a, b T, c *pkg.U`); unnamed lists (`int, error`) declare nothing. */
function declareParams(vars: Vars, toks: Tok[], open: number): void {
  const els = commaList(toks, open + 1, skipGroup(toks, open) - 1);
  const named = els.some((el) => el.length > 1 && el[0].kind === 'id' && !isOp(el[1], '.') && !(isOp(el[1], '[') && skipGroup(el, 1) === el.length));
  if (!named) return;
  let pending: string[] = [];
  for (const el of els) {
    if (el.length === 1) pending.push(el[0].t);
    else {
      const type = typeName(el.slice(1));
      for (const n of [...pending, el[0].t]) declare(vars, n, type);
      pending = [];
    }
  }
  for (const n of pending) declare(vars, n, undefined);
}
/** `var a, b T` / `var a = T{}` spec [a, b) into `vars`; returns the names. */
function varSpec(toks: Tok[], a: number, b: number, vars: Vars): string[] {
  const names: string[] = [];
  let j = a;
  while (j < b && toks[j].kind === 'id') {
    names.push(toks[j].t);
    if (!isOp(toks[j + 1], ',')) break;
    j += 2;
  }
  j++;
  let eq = j;
  while (eq < b && !isOp(toks[eq], '=')) eq++;
  const type = eq > j ? typeName(toks.slice(j, eq)) : eq < b && names.length === 1 ? literalType(toks, eq + 1) : undefined;
  for (const n of names) declare(vars, n, type);
  return names;
}

export function readGoFile(path: string, text: string): GoFile {
  const { toks, errors } = tokenize(text.replace(/\r\n?/g, '\n'));
  const file: GoFile = { path, errors, imports: new Map(), decls: [], fields: new Map(), methods: [], sites: [] };

  for (const [a, b] of statements(toks, 0, toks.length)) {
    const kw = toks[a].t;
    if (kw === 'import') {
      for (const [s] of specs(toks, a, b)) {
        const alias = toks[s].kind === 'lit' ? undefined : toks[s].t;
        const lit = toks[alias ? s + 1 : s];
        if (lit?.kind !== 'lit') continue;
        const from = lit.t.slice(1, -1);
        const local = alias ?? defaultPackageName(from);
        if (local !== '_' && local !== '.') file.imports.set(local, from);
      }
    } else if (kw === 'type') {
      for (const [s, e] of specs(toks, a, b)) typeSpec(file, toks, s, e);
    } else if (kw === 'var' || kw === 'const') {
      for (const [s, e] of specs(toks, a, b)) {
        const names = varSpec(toks, s, e, new Map());
        let eq = s;
        while (eq < e && !isOp(toks[eq], '=')) eq++;
        const kind = eq < e && toks[eq + 1]?.t === 'func' ? 'function' : 'const';
        for (const name of names) if (name !== '_') file.decls.push({ name, kind });
        walkBody(file, toks, eq + 1, e, names.find(exported) ?? '', new Map());
      }
    } else if (kw === 'func') funcDecl(file, toks, a, b);
  }
  return file;
}

function typeSpec(file: GoFile, toks: Tok[], s: number, e: number): void {
  if (toks[s]?.kind !== 'id') return;
  const name = toks[s].t;
  let j = s + 1;
  if (isOp(toks[j], '[') && skipGroup(toks, j) - j > 3) j = skipGroup(toks, j); // type parameters, not an array length
  if (isOp(toks[j], '=')) j++;
  const head = toks[j]?.t;
  const kind = head === 'struct' ? 'class' : head === 'interface' ? 'interface' : 'type';
  if (name !== '_') file.decls.push({ name, kind });
  if (kind === 'type' || !isOp(toks[j + 1], '{')) return;
  // Struct fields (for `recv.field.M()`) and embedded types (struct and interface embedding: `extends`).
  const from = exported(name) ? name : '';
  const fields: Vars = new Map();
  for (const [fa, fb] of statements(toks, j + 2, skipGroup(toks, j + 1) - 1)) {
    let line = toks.slice(fa, fb);
    if (line.at(-1)?.kind === 'lit') line = line.slice(0, -1); // struct tag
    const embedded = typeName(line);
    if (embedded) {
      const [qualifier, type] = embedded.includes('.') ? embedded.split('.') : [undefined, embedded];
      file.sites.push({ from, kind: 'extends', target: qualifier ? { ref: 'binding', name: qualifier, member: type } : { ref: 'binding', name: type } });
      fields.set(type, embedded); // an embedded field is named after its type
    } else if (kind === 'class') {
      const els = commaList(line, 0, line.length);
      const last = els.at(-1) ?? [];
      const type = typeName(last.slice(1));
      for (const el of [...els.slice(0, -1), last.slice(0, 1)]) if (el.length === 1 && el[0].kind === 'id') fields.set(el[0].t, type);
    }
  }
  if (kind === 'class') file.fields.set(name, fields);
}

function funcDecl(file: GoFile, toks: Tok[], a: number, b: number): void {
  const vars: Vars = new Map();
  let j = a + 1;
  let recv: string | undefined;
  if (isOp(toks[j], '(')) {
    const [el] = commaList(toks, j + 1, skipGroup(toks, j) - 1);
    const named = el && el.length > 1 && el[0].kind === 'id' && !isOp(el[1], '.') && !isOp(el[1], '[');
    recv = el && typeName(named ? el.slice(1) : el)?.split('.')[0];
    if (named && recv) declare(vars, el[0].t, recv);
    j = skipGroup(toks, j);
  }
  if (toks[j]?.kind !== 'id') return;
  const name = toks[j++].t;
  if (isOp(toks[j], '[')) j = skipGroup(toks, j); // type parameters
  if (!isOp(toks[j], '(')) return;
  declareParams(vars, toks, j);
  j = skipGroup(toks, j);
  if (isOp(toks[j], '(')) {
    declareParams(vars, toks, j); // named results
    j = skipGroup(toks, j);
  }
  // The body is the first `{` that does not belong to a result type (`struct{}`, `interface{}`).
  for (; j < b && !isOp(toks[j], '{'); j++) {
    if ((toks[j].t === 'struct' || toks[j].t === 'interface') && isOp(toks[j + 1], '{')) j = skipGroup(toks, j + 1) - 1;
    else if (isOp(toks[j], '(') || isOp(toks[j], '[')) j = skipGroup(toks, j) - 1;
  }
  let from = exported(name) ? name : '';
  if (recv) {
    from = exported(recv) ? (exported(name) ? `${recv}.${name}` : recv) : '';
    file.methods.push({ type: recv, name });
  } else if (name !== 'init' && name !== '_') file.decls.push({ name, kind: 'function' });
  if (j < b) walkBody(file, toks, j + 1, skipGroup(toks, j) - 1, from, vars);
}

// ponytail: one flat scope per function (a local declared anywhere in it shadows package names everywhere
// in it); per-block scopes if a real codebase shows wrong edges from that.
function walkBody(file: GoFile, toks: Tok[], a: number, b: number, from: string, vars: Vars): void {
  for (let k = a; k < b; k++) {
    if (isOp(toks[k], ':=')) {
      const names: string[] = [];
      for (let j = k - 1; toks[j]?.kind === 'id'; j -= 2) {
        names.unshift(toks[j].t);
        if (!isOp(toks[j - 1], ',')) break;
      }
      for (const n of names) declare(vars, n, names.length === 1 ? literalType(toks, k + 1) : undefined);
    } else if (toks[k].t === 'var' && toks[k].kind === 'id') {
      const end = stmtEnd(toks, k, b);
      for (const [s, e] of specs(toks, k, end)) varSpec(toks, s, e, vars);
    } else if (toks[k].t === 'func' && isOp(toks[k + 1], '(')) declareParams(vars, toks, k + 1); // function literal
  }

  const site = (kind: CallSite['kind'], target: RawHint, ifType?: string) => file.sites.push({ from, kind, target, ...(ifType ? { ifType } : {}) });
  // In an `if`/`for`/`switch` head, `X {` opens the block: Go requires a literal there to be parenthesized.
  const heads: number[] = [];
  let depth = 0;
  for (let k = a; k < b; k++) {
    const tok = toks[k];
    if (tok.kind === 'op') {
      if (tok.t === '{' && heads.at(-1) === depth) heads.pop();
      if (tok.t in CLOSE) depth++;
      else if (')]}'.includes(tok.t)) depth--;
      continue;
    }
    if (tok.kind !== 'id') continue;
    if (HEADS.has(tok.t)) heads.push(depth);
    if (KEYWORDS.has(tok.t)) continue;
    if (isOp(toks[k - 1], '.')) {
      // A method called on a call result or an index expression: `f().g()`, `xs[0].g()`.
      if (isOp(toks[k + 1], '(') && (isOp(toks[k - 2], ')') || isOp(toks[k - 2], ']'))) site('calls', UNKNOWN);
      continue;
    }
    const chain = [tok.t];
    let m = k + 1;
    while (isOp(toks[m], '.') && toks[m + 1]?.kind === 'id') chain.push(toks[m + 1].t), (m += 2);
    if (isOp(toks[m], '(')) {
      const hint = callHint(chain, vars);
      if (hint) site('calls', hint);
    } else if (isOp(toks[m], '{') && heads.at(-1) !== depth && !vars.has(chain[0])) {
      if (chain.length === 1) site('instantiates', { ref: 'binding', name: chain[0] }, chain[0]);
      else if (chain.length === 2 && file.imports.has(chain[0])) site('instantiates', { ref: 'binding', name: chain[0], member: chain[1] });
    }
    k = m - 1;
  }
}

function callHint(chain: string[], vars: Vars): RawHint | undefined {
  const [x, member, inner] = chain;
  const local = vars.has(x);
  const type = vars.get(x);
  if (chain.length === 1) return local ? UNKNOWN : BUILTINS.has(x) ? undefined : { ref: 'binding', name: x };
  if (chain.length === 2) return !local ? { ref: 'binding', name: x, member } : type ? { ref: 'typed', typeName: type, member } : UNKNOWN;
  if (chain.length === 3 && type && !type.includes('.')) return { ref: 'field', type, field: member, member: inner };
  return UNKNOWN;
}

/** The name an import binds without an alias: the last path element, skipping a `/vN` major version and a `.vN` suffix. */
function defaultPackageName(path: string): string {
  const parts = path.split('/');
  const last = /^v\d+$/.test(parts.at(-1)!) && parts.length > 1 ? parts.at(-2)! : parts.at(-1)!;
  return last.replace(/\.v\d+$/, '').replace(/^go-/, '').replace(/[-.]/g, '_');
}

/** Facts for every file of one Go package; `text` undefined = unreadable (a parse error). */
export function extractGoPackage(files: { path: string; text: string | undefined }[]): ModuleFacts[] {
  const read = files.map((f) => (f.text === undefined ? undefined : readGoFile(f.path, f.text)));
  const parsed = read.filter((f): f is GoFile => !!f);
  const home = new Map<string, string>(); // package-level name -> declaring file (the first wins)
  const types = new Set<string>();
  const fields = new Map<string, { vars: Vars; file: GoFile }>(); // struct -> its fields and declaring file
  const members = new Map<string, Set<string>>();
  for (const f of parsed) {
    for (const d of f.decls) {
      if (!home.has(d.name)) home.set(d.name, f.path);
      if (d.kind === 'class' || d.kind === 'interface' || d.kind === 'type') types.add(d.name);
    }
    for (const [t, vars] of f.fields) if (!fields.has(t)) fields.set(t, { vars, file: f });
    for (const m of f.methods) if (exported(m.name)) members.set(m.type, (members.get(m.type) ?? new Set()).add(m.name));
  }
  const sibling = (path: string) => `./${posix.basename(path)}`;

  return files.map(({ path }, i) => {
    const f = read[i];
    if (!f) return { path, pieces: [], imports: [], reexports: [], sites: [], locals: new Map(), parseErrors: 1 };
    const pieces: CodePiece[] = [];
    for (const d of f.decls) {
      if (!exported(d.name) || home.get(d.name) !== path || pieces.some((p) => p.name === d.name)) continue;
      const ms = d.kind === 'class' ? [...(members.get(d.name) ?? [])].sort() : [];
      pieces.push(ms.length ? { ...d, members: ms } : { ...d });
    }
    const locals = new Map<string, string | undefined>();
    const imports: ImportFact[] = [];
    for (const [name, at] of home) {
      if (at === path || !exported(name)) locals.set(name, at === path && exported(name) ? name : undefined);
      else imports.push({ local: name, imported: name, from: sibling(at), typeOnly: false });
    }
    // A field typed `pkg.T` names `pkg` as the struct's file imports it: borrowed when this file does not.
    const packages = new Map(f.imports);
    const sites: CallSite[] = [];
    for (const s of f.sites) {
      if (s.ifType && !types.has(s.ifType)) continue;
      let target = s.target;
      if (target.ref === 'field') {
        const struct = fields.get(target.type);
        const type = struct?.vars.get(target.field);
        const qualifier = type?.includes('.') ? type.split('.')[0] : undefined;
        if (qualifier && !packages.has(qualifier) && struct!.file.imports.has(qualifier)) packages.set(qualifier, struct!.file.imports.get(qualifier)!);
        target = type ? { ref: 'typed', typeName: type, member: target.member } : UNKNOWN;
      }
      sites.push({ from: s.from, kind: s.kind, target });
    }
    for (const [local, from] of packages) imports.push({ local, imported: '*', from, typeOnly: false });
    const reexports = files.filter((o) => o.path !== path).map((o) => ({ exported: '*', imported: '*', from: sibling(o.path) }));
    return { path, pieces, imports, reexports, sites, locals, parseErrors: f.errors };
  });
}

// Every repo `.go` file's directory -> its first file (sorted), per `files` set.
const packageIndex = new WeakMap<Set<string>, Map<string, string>>();
function packageFile(dir: string, files: Set<string>): string | undefined {
  let index = packageIndex.get(files);
  if (!index) {
    index = new Map();
    for (const f of [...files].sort()) if (f.endsWith('.go') && !index.has(posix.dirname(f))) index.set(posix.dirname(f), f);
    packageIndex.set(files, index);
  }
  return index.get(dir);
}

/** A Go import path (or a synthetic `./sibling.go`) as a repo file: any file of the package, via `go.mod` module paths. */
export function resolveGoImport(fromPath: string, spec: string, files: Set<string>, modules: [module: string, dir: string][]): string | 'external' {
  if (spec.startsWith('./')) {
    const path = posix.join(posix.dirname(fromPath), spec);
    return files.has(path) ? path : 'external';
  }
  let best: [string, string] | undefined;
  for (const [mod, dir] of modules) {
    if ((spec === mod || spec.startsWith(`${mod}/`)) && mod.length > (best?.[0].length ?? -1)) best = [mod, dir];
  }
  if (!best) return 'external'; // the standard library or another module
  return packageFile(posix.normalize(posix.join(best[1], spec.slice(best[0].length))), files) ?? 'external';
}

/** `module` path of every `go.mod` in the directories (or their ancestors) of the repo's Go files. */
export async function loadGoModules(repoRoot: string, files: Iterable<string>): Promise<[module: string, dir: string][]> {
  const dirs = new Set<string>();
  for (const f of files) {
    if (!f.endsWith('.go')) continue;
    for (let d = posix.dirname(f); !dirs.has(d); d = posix.dirname(d)) {
      dirs.add(d);
      if (d === '.') break;
    }
  }
  const out: [string, string][] = [];
  for (const dir of [...dirs].sort()) {
    const text = await readFile(join(repoRoot, dir, 'go.mod'), 'utf8').catch(() => undefined);
    const mod = text && /^module\s+"?([^\s"]+)"?/m.exec(text)?.[1];
    if (mod) out.push([mod, dir]);
  }
  return out;
}
