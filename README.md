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

it also runs packages that live in automerge-repo 3, on a patchwork that is
still on automerge-repo 2. a module url with a long (32-byte) id is read
through the tray's own repo 3 node (`src/patchwork/repo3/`), connected to
`wss://staging.subduction.sync.inkandswitch.com` on a `KeyhiveBackend`:

- it signs as you, with the keypair the page's `window.hive` holds, or as a
  key of its own if the page has no keyhive
- it imports the public read and edit keys alphaville ships, so anything made
  public to patchwork (`pushwork --public-access read`) opens too
- a package's `patchwork.plugins` go into the page's package database
- it answers the service worker for long ids, both the requests it posts to
  the tab and those it broadcasts on `@patchwork/handoff`, the way the
  bootloader's resolver would. the page's own resolver would answer those
  with automerge-repo 2 and fail, so the tray takes the reply port first
- a long-id package gets the tray's own repo 3 stack for the names the page
  maps to repo 2: `@automerge/automerge-repo` (and `/slim`, `/sedimentree`),
  `@automerge/automerge`, `@automerge/automerge-repo-keyhive`,
  `@automerge/automerge-repo-subduction` and its websocket and indexeddb
  adapters, `@keyhive/keyhive`, `@automerge/subduction`. they're scoped to the
  package's paths (and to the whole of a long-id catalog), and they win over
  the package's own imports.json, so a tool's `Repo` is `window.__repo`'s.
  their init functions wait for the tray's wasm and start nothing
- the JavaScript files the tray serves for a long-id package have their bare
  imports rewritten to the URLs that scope would give them (es-module-lexer),
  so they resolve where an import map can't: in workers, or when the map
  came too late. a rewritten file points into this version of the tray, so
  it's `no-store`; a file with nothing to rewrite is cached as before

the repo 3 stack is a chunk of its own (~700kB), started when the tray loads;
its Repo is `window.__repo` and its keyhive (a `LocalKeyhive`) is
`window.__hive` (the page's `window.repo` and `window.hive` are repo 2's). its wasm
(automerge, subduction, keyhive: ~7MB) is three files beside it in `tool/`,
fetched from `./`. every handoff it hears is logged to the console, with what
it decided and what it answered. when it starts listening it posts `{type: "online"}`
on `@patchwork/handoff`, as the page's automerge worker does when it boots, so
the service worker re-broadcasts any handoff still in flight: a long-id
request made before pop was listening gets answered instead of timing out.

while the weasel is up, it patches the page's `OverlayRepo.prototype.find`
(`@inkandswitch/patchwork-providers`, the page's own copy) so a
`<patchwork-view>` finds a long url in repo 3: the handle it gets is repo 3's
own (a view at the heads, for a pinned url), so a repo 3 tool gets what it
expects, and so does its `element.repo.find` of a linked long doc. short urls
go to the original. no provider remaps a long url (the patch skips the
`repo:handle-descriptor` round trip), and a repo 2 tool handed one gets the
repo 3 handle too. unmounting puts the original back.

each long-id package is followed to its new versions the way the page's
ModuleWatcher follows the ones it can see: a push settles for 250ms, one read
at a time (changes during it are one more read), a failed read is tried again
after 1, 2, 5, 10 and 20s, and a watch that can't attach yet keeps trying. a
new version is added to the package database and announced; a package whose
plugins are in its entry module is the page's to import, so its ModuleWatcher
is asked to `recheck` it.

the weasel's menu has **create new →**: every `patchwork:datatype` the repo 3
packages bring. picking one imports the datatype from the package's pinned
path (through the service worker, so from pop), makes a document in repo 3
with its `init` and `@patchwork: { type, suggestedImportUrl }`, puts a
`{ name, type, url }` link at the top of the account's root folder, and opens
it. the document is private: keyhive gives it to the key pop signs with,
which is yours on a page with a keyhive identity and otherwise this browser's
own. so the sync server can keep it, pop grants the server Relay (as
alphaville does), learning its key from the dial.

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
