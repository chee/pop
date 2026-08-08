# pop

**p**atchwork **o**perator **p**operator

**p**op **o**nto **p**atchwork

## getting

```sh
jsr add @chee/pop
```

## pop imports

```sh
pop imports emit
```

emit an `imports.json`

## pop cat

Build a patchwork **catalog**: so packages can coördinate

The catalog url goes in `package.json`, patchwork reads it at load time:

```jsonc
// package.json
"patchwork": { "catalog": "automerge:<doc-url>" }
```

Everything else is pop's business, so it lives in `pop.json`

```jsonc
// pop.json
{
  "imports": {
    "catalog": ["solid-js", "@codemirror/*"],
    "skip": ["provided-by-the-page"]
  }
}
```

```sh
pop cat init                 # create a catalog, record it in package.json
pop cat init <url>           # ... or join one that already exists
pop cat init --force         # ... even if this package already names one
pop cat down                 # set dependencies to the catalog's versions
pop cat up                   # build and send the catalog to the sync server
pop cat pack --out ./catpack # build everything somewhere you can peep about it
```


## `pop.json#imports`

everything is shared through the catalog unless `pop.json` says otherwise.

| | |
|---|---|
| `bundle` | default. include in bundle like normal |
| `catalog` | the version the catalog already holds wins, so packages converge on one copy |
| `local` | output to the build dir, mention in local importmap |
| `skip` | provided by the runtime. not catalogued, left bare |

entries are package names or `@scope/*` wildcards. longest pattern wins

`@automerge/*`, `@keyhive/*` and `@inkandswitch/patchwork-*` are skipped by
default (override with share: [])

a skipped package is not walked into, so its subtree stays out too

## `imports.json`

the importmap config for this package, scoped to the tool in patchwork.

```json
{ "debug": "/automerge%3A<catalog-id>/debug" }
```

it's at root by default. `package.json#exports` can reroute it

```json
"exports": { "./imports.json": "./dist/imports.json" }
```


## catalog

**the catalog doc** links to one doc per package, and holds the re-exporters
and `scopes.json` — how packages inside the catalog resolve each other.

```jsonc
// the catalog doc
{
  "@patchwork": { "type": "directory" },
  "@codemirror/state@6.7.1": "automerge:…",   // a doc; the resolver hops in
  "@codemirror/state": { …a js mimeType re-exporter… },
  "scopes.json": { …the scope config for this catalog… }
}
```

Two catalogs naming the same `name@version` can share the package doc rather
than a copy of it.

```json
{
  "/automerge%3A<cat>/debug@4.4.3/": {
    "ms": "/automerge%3A<cat>/ms@2.1.3/index.js"
  }
}
```

the tool only outputs scopes, no global imports

## reëxporters

every package gets one at `<name>` and one at `<name>@<version>`:

```js
export * from "./debug@4.4.3/src/browser.js";
export { default } from "./debug@4.4.3/src/browser.js";
```

a module can be imported by URL with no import map at all

## systray tool

we have a patchwork system-tray tool (later this should be part of the system)
that takes care of injecting importmap scopes for package `imports.json` and
catalogs.

```sh
deno task build     # -> tool/ and dist/
pushwork tool       # -> a doc you can install
```

## bundler plugins


```js
// vite.config.js
import pop from "pop/vite"

export default { plugins: [pop()] }
```

```js
// esbuild.js
import pop from "pop/esbuild"

await esbuild.build({ entryPoints: ["src/index.ts"], bundle: true, plugins: [pop()] })
```

`imports.json` is read before the build starts and written back afterwards, to
the path `exports["./imports.json"]` names — so a package that keeps it in
`dist/` still has it there after a build that emptied `dist/`. With no export to
follow it lands in the build directory, and pop says so:

```
pop: package.json doesn't export "./imports.json", so patchwork will never ask
for it. Add "./imports.json": "./dist/imports.json" to exports.
```

`pop({imports: false})` if you are putting the file there yourself.

### version clashes

if you are about to send a version the catalog doesn't have, while it already
holds another of the same name, `cat up` stops and asks:

```
pop: 1 version(s) differ from the catalog:

  nanoid  you have 5.0.9, the catalog has 5.1.16

  nanoid: [c]atalog keeps 5.1.16, or [m]ine wins with 5.0.9?
```

taking the catalog's version writes it into `package.json` and stops, because
the files aren't in your `node_modules` yet: install, then `cat up` again.
`--mine` and `--theirs` answer for everything without asking, and are required
when nothing is attached to a terminal. a `name@version` already linked is
left alone — the version is in the key, so what is behind it cannot have
changed

## pop goes the weasel
