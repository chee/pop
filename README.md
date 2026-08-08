# pop

Builds a patchwork **catalog**: a shared, forkable document that packages
resolve their dependencies through, so two packages using the same catalog get
the same module — not the same version number, the same instance.

The catalog url goes in `package.json`, because patchwork reads it at load
time:

```jsonc
// package.json
"patchwork": { "catalog": "automerge:<doc-url>" }
```

Everything else is pop's business, so it lives in `pop.json`, which is
optional:

```jsonc
// pop.json
{
  "catalog": {
    "local": ["fussy-lib"],
    "skip": ["provided-by-the-page"]
  }
}
```

```sh
pop                          # the menu
pop cat init                 # create a catalog, record it in package.json
pop cat init <url>           # ... or join one that already exists
pop cat init --force         # ... even if this package already names one
pop cat down                 # set dependencies to the catalog's versions
pop cat pack                 # build it and stage a copy, change nothing
pop cat up                   # write imports.json, send the catalog up
pop cat pack --out ./staged  # stage somewhere you can look at
```

`catalog` works anywhere `cat` does. Catalogs are the only thing pop does so
far; the subcommand leaves room for the things it doesn't.

A catalog is required — pop won't guess one, and `init` won't replace one you
already name without `--force`. Forcing doesn't delete the old catalog: other
packages may still use it, and this one's `imports.json` still points into it
until the next `pack`.

`cat up` always pushes; `cat pack` never does. `pack` is for looking at, so it
touches nothing you own — it stages a copy instead, in a temp directory unless
`--out` says otherwise:

    <stage>/package/   your package as pushwork would send it, plus imports.json
    <stage>/catalog/   the catalog, flattened onto a filesystem

The copy obeys `.pushworkignore` and leaves out `node_modules`, `.git` and
`.pushwork`, so what you are looking at is what would go up. `cat up` is the
one that writes `imports.json` into your package.

## Running it

A Deno program. `bin/pop` is a shell wrapper that runs it with the permissions
it actually needs, so it works from `$PATH` or as an npm `bin`:

```sh
./bin/pop cat up
deno task pop cat up    # the same thing
deno task test
deno task check
```

    --allow-read --allow-write  node_modules, the staging dir, imports.json
    --allow-env                 NO_COLOR, DEBUG, PATCHWORK_SYNC_SERVER
    --allow-net                 the sync server, and 127.0.0.1 while jspm
                                traces the staged catalog over http
    --allow-run --allow-sys     esbuild spawns its own binary

Output is coloured when stdout is a terminal. `NO_COLOR` turns it off,
`FORCE_COLOR` turns it on through a pipe.

`package.json` stays for the npm side: the `patchwork` export condition serves
`src/patchwork/systray.ts` to the browser, which never runs under Deno.

## What happens to each dependency

Everything is shared through the catalog unless `pop.json` says otherwise.

| | |
|---|---|
| `share` | the default. the version the catalog already holds wins, so packages converge on one copy |
| `local` | this package's own installed version, resolved for it alone |
| `skip` | provided by the runtime. not catalogued, left bare |

Entries are package names or `@scope/*` wildcards. Longest pattern wins, so an
exact name beats a wildcard and your lists beat the defaults.

`@automerge/*`, `@keyhive/*` and `@inkandswitch/patchwork-*` are skipped by
default; name one under `share` to catalogue it anyway.
`automerge:` and `link:` dependencies are never catalogued — other patchwork
packages are service-worker URLs and don't belong in one.

A skipped package is not walked into, so its subtree stays out too. When a
catalogued package *imports* a skipped one, the specifier is left alone rather
than failing the build — the page provides it, so it is not pop's to resolve.
`node:` builtins are treated the same way.

## Two artifacts, two places

**`imports.json`** belongs to the package. The loader injects it as a scope on
the package's own path.

```json
{ "debug": "/automerge%3A<cat>/debug@4.4.3/src/browser.js" }
```

`package.json` says where it is. The tool only asks for the file from packages
that advertise it — asking every package and taking the 404 makes the automerge
worker log a resolution failure per package per load — and it fetches the path
the export names:

```json
"exports": { "./imports.json": "./dist/imports.json" }
```

So the export is the answer, not a convention: every command writes the file
where the export says, and a bundler that empties its output directory has to
put it back there. pop adds the export, pointing next to `package.json`, if the
package hasn't got one.

**The catalog doc** links to one doc per package, and holds the re-exporters
and `scopes.json` — how packages inside the catalog resolve each other.

```jsonc
// the catalog doc
{
  "@patchwork": { "type": "directory" },
  "@codemirror/state@6.7.1": "automerge:…",   // a doc; the resolver hops in
  "@codemirror/state": { …a UnixFileEntry re-exporter… },
  "scopes.json": { …a UnixFileEntry… }
}
```

Every directory is its own doc, nested ones included, and every file is a
patchwork `UnixFileEntry` whose text content is an `ImmutableString` — a plain
string would be a collaborative text object merged character by character, and
file contents are replaced wholesale, never co-edited.

Two catalogs naming the same `name@version` can share the package doc rather
than a copy of it.

```json
{
  "/automerge%3A<cat>/debug@4.4.3/": {
    "ms": "/automerge%3A<cat>/ms@2.1.3/index.js"
  }
}
```

A catalog contributes **scopes only, never global imports**. Nothing claims a
global name, so two catalogs can be installed at once without colliding and
there is no merge order to get right. Packages still share a module when they
agree, because agreement means pointing at the same URL.

## Re-exporters

Every package gets one at `<name>` and one at `<name>@<version>`:

```js
export * from "./debug@4.4.3/src/browser.js";
export { default } from "./debug@4.4.3/src/browser.js";
```

So a module can be imported by URL with no import map at all, which is what
makes a hand-written package possible. They have no extension, so `mimeType` is
set explicitly — the resolver serves a bare string as JSON otherwise.

The versioned one shares a key with the package folder. A doc node carrying
`content` is served as a file *and* still walked into when the path continues,
so `<name>@<version>` is both. (If a package has a real root file called
`content` or `mimeType`, pop skips its versioned re-exporter and says so.)

## CommonJS

CJS is converted to ESM with esbuild, keeping the package's own dependencies
external so the catalog's scopes resolve them.

esbuild turns a `require()` of an external into a `__require()` that throws — it
can't hoist a call-position require into a static import. Since the externals
are known up front, pop imports them in a banner and makes `__require` a lookup
over them. Named exports come from `cjs-module-lexer`, the same way Node's own
interop finds them.

Verified end to end on `debug`: default export, named exports, and
`require('ms')` reaching a real external module.

Anything still CommonJS after that is reported rather than silently emitted
into a map that fails at runtime.

## The system-tray tool

pop is also a patchwork tool. It watches the module settings and, for each
installed package, injects its `imports.json` scoped to that package's path and
the `scopes.json` of whatever catalog its `package.json#patchwork.catalog`
names — once per catalog, never as global imports.

It exists as a tool rather than in the loader so it can ship without being
core, and so anyone who disagrees can replace it.

The tray is a button with the number of catalogs on it. Open it and it lists
each catalog, how many scopes it injected, and the packages resolving through
it, with the size of each package's `imports.json` — or the error, if fetching
one failed, in which case the button says so too. A catalog opens as a
document. `rescan` picks up a package the change events missed.

There is nothing to configure, so there is nothing to click except to look.
Being able to look is the point: an import map only reaches modules loaded
after it is inserted, so "the scope is there but the package already resolved
without it" is the failure this makes visible.

The component is mounted as `(element, repo) => cleanup` with no document of
its own, and syncs after the ModuleWatcher's `doneLoading` — its `handles` are
empty until then, and a tray that mounted first used to see nothing forever.

It is Solid through `solid-js/html` rather than JSX, because the build is
esbuild and solid's JSX wants its babel transform. `solid-js` is on patchwork's
importmap, so it stays external like everything else the page provides — the
build fails if a `node_modules` input reaches the output.

```sh
deno task build     # -> tool/ and dist/
pushwork tool       # -> a doc you can install
```

`tool/` *is* a patchwork package: a `package.json` with a `patchwork` export
condition, and browser-ready modules. It is built rather than pushed as source
because patchwork imports the entry straight into the browser, which will not
run TypeScript.

The two modules stay two files. `systray.js` carries only descriptors and a
`load()`, because the module-loader worker reads it with no import map and
structuredClones what it finds; the tool itself arrives through the dynamic
`import("./tray.js")` inside `load()`. The build fails if a static import
ever appears in the entry, since that is exactly what the worker cannot do.

It registers a `patchwork:component` tagged `system-tray`, which the frame
mounts for the whole session. `src/patchwork/systray.ts` is the entry module
patchwork reads in a worker, so it has no imports and carries only metadata and
`load`; the injection lives in `src/patchwork/catalogs.ts` and the UI in
`src/patchwork/tray.ts`, behind that dynamic import.

## The bundler plugins

A bundler's instinct is to inline every dependency, which is the one thing a
catalog exists to prevent: two tools that meant to share a module get a copy
each, and a singleton stops being one. `pop/vite` and `pop/esbuild` leave them
bare instead, so the bundle carries only your own source and the page resolves
the rest.

```js
// vite.config.js
import pop from "pop/vite"

export default { plugins: [pop()] }
```

```js
// or the same list, said to esbuild
import pop from "pop/esbuild"

await esbuild.build({ entryPoints: ["src/index.ts"], bundle: true, plugins: [pop()] })
```

External is everything `imports.json` names — a subpath of a catalogued package
included, since the map entry resolves the package and the rest of the path
rides along — everything `pop.json` skips, and `node:` builtins. Anything else
bare is bundled: nothing is going to resolve it at runtime. Before the first
`cat pack` there is no `imports.json`, so the dependencies pop is about to
catalogue stand in for it, and a build that happens first gets the same answer.

Either `pop()` takes `{root, external}` if the bundler's root isn't where
`package.json` is, or you have specifiers of your own to leave alone. The vite
one keeps whatever is already in `build.rollupOptions.external`.

`imports.json` is read before the build starts and written back afterwards, to
the path `exports["./imports.json"]` names — so a package that keeps it in
`dist/` still has it there after a build that emptied `dist/`. With no export to
follow it lands in the build directory, and pop says so:

```
pop: package.json doesn't export "./imports.json", so patchwork will never ask
for it. Add "./imports.json": "./dist/imports.json" to exports.
```

`pop({imports: false})` if you are putting the file there yourself.

They are built to `dist/` for the same reason the tool is: someone else's
toolchain imports them, under node, which will not run TypeScript.

## Sending it up

Subduction doesn't go through a network adapter — a `WebSocketClientAdapter`
connects but never reports as connected, so the Repo takes
`subductionWebsocketEndpoints` instead. And `repo.flush()` writes to storage,
of which there is none here, so a push isn't real until the server advertises
heads we already contain. pop waits for that and fails loudly if it never
arrives, rather than exiting zero on a push that went nowhere.

A push is a merge: it replaces the keys pop owns and leaves the rest of the
document alone, because a catalog is shared.

### version clashes

If you are about to send a version the catalog doesn't have, while it already
holds another of the same name, `cat up` stops and asks:

```
pop: 1 version(s) differ from the catalog:

  nanoid  you have 5.0.9, the catalog has 5.1.16

  nanoid: [c]atalog keeps 5.1.16, or [m]ine wins with 5.0.9?
```

Pushing anyway isn't an error — the key has the version in it, so both can sit
there. But then two packages that meant to share a copy have two, which is what
a catalog is for avoiding.

Taking the catalog's version writes it into `package.json` and stops, because
the files aren't in your `node_modules` yet: install, then `cat up` again.
`--mine` and `--theirs` answer for everything without asking, and are required
when nothing is attached to a terminal. A `name@version` already linked is
left alone — the version is in the key, so what is behind it cannot have
changed.

Per-doc acknowledgement is a progress bar, not a gate. `getSyncInfo` lags and
for some docs never arrives: create twenty at once and it reports fourteen,
forever, while all twenty are fetchable from a fresh process. Waiting on it
hung. Only the catalog is required to land, because it is the one document a
reader starts from and everything else is reachable through it — which is what
pushwork does too. Anything still unconfirmed is reported, not fatal.

## Known limits

- **Not yet run in a browser.** The maps and the doc are the right shape in
  tests; module identity across two packages has not been checked against a
  real service worker.
- **`--out` is a debugging view, not the document.** A filesystem can't carry a
  mimeType, and can't make a name both a file and a directory, so the versioned
  re-exporters are omitted on disk.
- **No TypeScript or JSX** in dependencies.
- Wildcard exports, conditional exports beyond the configured `env`, and wasm
  side files are untested.

## Layout

    bin/pop             shell wrapper: deno run, with permissions
    deno.json           tasks and npm: import map
    src/config.ts       the catalog url, and pop.json
    src/materialise.ts  walk node_modules, read packages into memory
    src/transpile.ts    CommonJS -> ESM, externals kept bare
    src/generate.ts     jspm custom provider, import map generation
    src/doc.ts          assemble the patchwork directory doc
    src/push.ts         write it to the sync server
    src/cjs.ts          report anything that still cannot load
    src/imports.ts      where imports.json lives: whatever the exports say
    src/stage.ts        copy the package as pushwork would send it
    src/colour.ts       colour, when there is somewhere to put it
    src/externals.ts    what a bundler must not touch
    src/vite.ts         the vite plugin
    src/esbuild.ts      the esbuild plugin
    src/weasel.ts       an ermine

    src/patchwork/systray.ts   the plugin entry: metadata only, no imports
    src/patchwork/catalogs.ts  the injection, and what it did
    src/patchwork/tray.ts      the tray itself
