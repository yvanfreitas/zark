import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanProject } from '../src/index.js';
import { extractGoPackage, resolveGoImport } from '../src/code/go.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const one = (text: string) => extractGoPackage([{ path: 'p/a.go', text }])[0];

describe('extractGoPackage', () => {
  it('exported declarations are pieces; struct methods are members', () => {
    const mod = one(`package p
import "fmt"
// Doc comment with a { brace.
const (
	Max = 3
	min = 1
)
var Handler = func() {}
type Store struct {
	Name string \`json:"name"\`
}
type Reader interface{ Read() error }
type ID string
type List[T any] struct{ items []T }
func (s *Store) Get() {}
func (s Store) close() {}
func New() *Store { return &Store{} }
func helper() { fmt.Println("x") }
func init() {}
`);
    expect(mod.parseErrors).toBe(0);
    expect(mod.pieces).toEqual([
      { name: 'Max', kind: 'const' },
      { name: 'Handler', kind: 'function' },
      { name: 'Store', kind: 'class', members: ['Get'] },
      { name: 'Reader', kind: 'interface' },
      { name: 'ID', kind: 'type' },
      { name: 'List', kind: 'class' },
      { name: 'New', kind: 'function' },
    ]);
    expect(mod.locals.get('helper')).toBeUndefined();
    expect(mod.locals.has('helper')).toBe(true);
    expect(mod.imports).toEqual([{ local: 'fmt', imported: '*', from: 'fmt', typeOnly: false }]);
  });

  it('call sites: receiver, typed locals and params, fields, literals, control-statement heads', () => {
    const mod = one(`package p
import (
	"strings"
	db "example.com/m/store"
)
type Svc struct {
	repo *db.Repo
	db.Base
}
func (s *Svc) Run(c *Client, names ...string) {
	s.Stop()
	s.repo.Save()
	c.Do()
	var w Writer
	w.Write()
	x := &Client{}
	x.Do()
	y := build()
	y.Do()
	if v := len(names); v > 0 {
	}
	for _, k := range names {
		_ = strings.ToUpper(k)
	}
	if s == Default {
	}
	_ = db.Row{}
	f().g()
}
`);
    expect(mod.sites).toEqual([
      { from: 'Svc', kind: 'extends', target: { ref: 'binding', name: 'db', member: 'Base' } },
      { from: 'Svc.Run', kind: 'calls', target: { ref: 'typed', typeName: 'Svc', member: 'Stop' } },
      { from: 'Svc.Run', kind: 'calls', target: { ref: 'typed', typeName: 'db.Repo', member: 'Save' } },
      { from: 'Svc.Run', kind: 'calls', target: { ref: 'typed', typeName: 'Client', member: 'Do' } },
      { from: 'Svc.Run', kind: 'calls', target: { ref: 'typed', typeName: 'Writer', member: 'Write' } },
      { from: 'Svc.Run', kind: 'calls', target: { ref: 'typed', typeName: 'Client', member: 'Do' } },
      { from: 'Svc.Run', kind: 'calls', target: { ref: 'binding', name: 'build' } },
      { from: 'Svc.Run', kind: 'calls', target: { ref: 'unknown' } },
      { from: 'Svc.Run', kind: 'calls', target: { ref: 'binding', name: 'strings', member: 'ToUpper' } },
      { from: 'Svc.Run', kind: 'instantiates', target: { ref: 'binding', name: 'db', member: 'Row' } },
      { from: 'Svc.Run', kind: 'calls', target: { ref: 'binding', name: 'f' } },
      { from: 'Svc.Run', kind: 'calls', target: { ref: 'unknown' } },
    ]);
  });

  it('a package spans files: siblings are imported and re-exported', () => {
    const [a, b] = extractGoPackage([
      { path: 'p/a.go', text: 'package p\ntype Store struct{}\nfunc hidden() {}\n' },
      { path: 'p/b.go', text: 'package p\nfunc (s *Store) Get() { hidden() }\n' },
    ]);
    expect(a.pieces).toEqual([{ name: 'Store', kind: 'class', members: ['Get'] }]);
    expect(b.pieces).toEqual([]);
    expect(b.imports).toEqual([{ local: 'Store', imported: 'Store', from: './a.go', typeOnly: false }]);
    expect(b.locals.has('hidden')).toBe(true);
    expect(b.reexports).toEqual([{ exported: '*', imported: '*', from: './a.go' }]);
  });

  it('counts unbalanced brackets and unreadable files as parse errors', () => {
    expect(one('package p\nfunc F() {\n').parseErrors).toBe(1);
    expect(extractGoPackage([{ path: 'p/a.go', text: undefined }])[0].parseErrors).toBe(1);
  });
});

describe('resolveGoImport', () => {
  const files = new Set(['go/internal/store/a.go', 'go/internal/store/b.go', 'go/main.go']);
  const modules: [string, string][] = [['example.com/m', 'go']];
  it('maps module paths to a file of the package directory', () => {
    expect(resolveGoImport('go/main.go', 'example.com/m/internal/store', files, modules)).toBe('go/internal/store/a.go');
    expect(resolveGoImport('go/main.go', 'example.com/m', files, modules)).toBe('go/main.go');
    expect(resolveGoImport('go/main.go', 'example.com/m/missing', files, modules)).toBe('external');
    expect(resolveGoImport('go/main.go', 'fmt', files, modules)).toBe('external');
    expect(resolveGoImport('go/internal/store/a.go', './b.go', files, modules)).toBe('go/internal/store/b.go');
  });
});

const REPO: Record<string, string> = {
  '.git/HEAD': 'ref: refs/heads/main\n',
  'architecture/zark.yaml': 'schema: 1\nname: Go fixture\n',
  'architecture/entities/shop.yaml': 'id: shop\nname: Shop\nkind: app\n',
  'architecture/entities/api.yaml': 'id: api\nname: API\nkind: component\nparent: shop\nsource: [cmd/api, internal/api]\n',
  'architecture/entities/store.yaml': 'id: store\nname: Store\nkind: component\nparent: shop\nsource: internal/store\n',
  'go.mod': 'module example.com/shop\n\ngo 1.22\n',
  'cmd/api/main.go': `package main

import (
	"database/sql"

	"example.com/shop/internal/api"
	"example.com/shop/internal/store"
)

func main() {
	db, _ := sql.Open("pg", "")
	h := api.NewHandler(store.New(db))
	h.Show("1")
	for _, id := range []string{"a"} {
		if id == api.Default {
			continue
		}
	}
}
`,
  'internal/api/handler.go': `package api

import (
	"fmt"

	"example.com/shop/internal/store"
)

type Handler struct {
	store *store.Store
}

func NewHandler(s *store.Store) *Handler {
	return &Handler{store: s}
}

func (h *Handler) Show(id string) string {
	item, err := h.store.Get(id)
	if err != nil {
		return fmt.Sprint(err)
	}
	return render(item)
}
`,
  'internal/api/render.go': `package api

import "example.com/shop/internal/store"

const Default = "a"

func render(it store.Item) string { return it.ID }
`,
  'internal/store/get.go': `package store

func (s *Store) Get(id string) (Item, error) {
	s.log.Info("get " + id)
	row := s.db.QueryRow("select", id)
	return scan(row)
}

type Item struct{ ID string }

func scan(r interface{ Scan(...any) error }) (Item, error) {
	var it Item
	return it, nil
}
`,
  'internal/store/store.go': `package store

import (
	"database/sql"
	"errors"
)

// ErrNotFound is returned when no row matches.
var ErrNotFound = errors.New("not found")

type Store struct {
	db  *sql.DB
	log Logger
}

type Logger interface {
	Info(msg string)
}

func New(db *sql.DB) *Store {
	return &Store{db: db}
}
`,
  'internal/store/store_test.go': 'package store\n\nfunc TestGet() { New(nil) }\n',
};

const API_YAML = `# Generated by \`zark scan\` from cmd/api, internal/api. Do not edit.
# yaml-language-server: $schema=https://unpkg.com/zark/schema/code.json

component: api
modules:
  - path: cmd/api/main.go
    pieces:
      []
  - path: internal/api/handler.go
    pieces:
      - name: Handler
        kind: class
        members: [ Show ]
      - { name: NewHandler, kind: function }
  - path: internal/api/render.go
    pieces:
      - { name: Default, kind: const }
edges:
  - { from: cmd/api/main.go, to: internal/api/handler.go#NewHandler, kind: calls, count: 1 }
  - { from: cmd/api/main.go, to: store:internal/store/store.go#New, kind: calls, count: 1 }
  - { from: internal/api/handler.go#Handler.Show, to: store:internal/store/store.go#Store.Get, kind: calls, count: 1 }
  - { from: internal/api/handler.go#NewHandler, to: internal/api/handler.go#Handler, kind: instantiates, count: 1 }
unresolved: { calls: 1, external: 2, unowned: 0 }
`;

describe('scanProject on a Go module', () => {
  it('maps packages, cross-package calls and methods declared in another file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'zark-go-'));
    dirs.push(root);
    for (const [path, text] of Object.entries(REPO)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    }
    const { components, problems } = await scanProject(join(root, 'architecture'));
    expect(problems).toEqual([]);
    const api = await readFile(join(root, 'architecture/code/api.yaml'), 'utf8');
    const store = await readFile(join(root, 'architecture/code/store.yaml'), 'utf8');
    expect(api).toBe(API_YAML);
    expect(store).not.toContain('store_test.go');
    expect(store).toContain('{ from: internal/store/store.go#Store.Get, to: internal/store/store.go#Logger, kind: calls, count: 1 }');
    expect(store).toContain('{ from: internal/store/store.go#New, to: internal/store/store.go#Store, kind: instantiates, count: 1 }');
    expect(components.map((c) => [c.id, c.parseErrors, c.unresolved])).toEqual([
      ['api', 0, { calls: 1, external: 2, unowned: 0 }], // h.Show on an untyped local; sql.Open, fmt.Sprint
      ['store', 0, { calls: 0, external: 2, unowned: 0 }], // errors.New, s.db.QueryRow (database/sql)
    ]);
  });
});
