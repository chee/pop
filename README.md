# pop

Builds a patchwork **catalog**: a shared, forkable place that packages resolve
their dependencies through, so two packages using the same catalog get the same
module — not the same version number, the same instance.

```sh
pop --catalog-path "/automerge%3A<catalog-doc-id>/"
```

Reads this package's dependencies, copies the graph out of `node_modules` into
a catalog directory keyed by `name@version`, and emits two maps.

## Two artifacts, two places

**`imports.json`** goes in the package. The loader injects it as a scope on the
package's own path, so it only ever affects this package.

```json
{
  "nanoid": "/automerge%3Acat/nanoid@5.1.16/index.browser.js",
  "mitt": "/automerge%3Acat/mitt@3.0.1/dist/mitt.mjs"
}
```

**`scopes.json`** goes in the catalog. It is how packages *inside* the catalog
resolve each other, including nested version conflicts.

```json
{
  "/automerge%3Acat/": { "c": "/automerge%3Acat/c@1.5.0/index.js" },
  "/automerge%3Acat/b@1.0.0/": { "c": "/automerge%3Acat/c@2.1.0/index.js" }
}
```

A catalog contributes **scopes only, never global imports**. Nothing in the
system claims a global name. Two catalogs can be installed at once without
colliding, because their scopes are keyed by different paths — so there is no
merge order to get right. Packages still share a module when they agree,
because agreement means pointing at the same URL rather than occupying the same
global slot, and disagreement costs nothing.

## How versions get chosen

`resolveLatestTarget` prefers a version already in the catalog over resolving a
fresh one. Reuse is the default, so a catalog converges rather than accumulating
near-duplicates. A genuine conflict — `a` needs `c@^1`, `b` needs `c@^2` — is
kept, and expressed as a scope on the consumer's path.

`automerge:` and `link:` dependencies are skipped. Other patchwork packages are
service-worker URLs and don't belong in a catalog.

## Known limits

**CommonJS is not converted.** A CJS entry cannot load in a browser and jspm
does not trace `require()`, so its dependencies are missing from the map. pop
detects this and says so rather than emitting a map that fails at runtime:

```
pop: 1 entry is CommonJS. They will not load in a browser, and their
dependencies are not in the map:
  ! debug (debug@4.4.3/src/browser.js)
```

Converting CJS to ESM is the main piece of work left. It is what makes esm.sh
and jspm.io big.

**Publishing is out of scope.** pop writes a directory tree. Getting that into
an automerge doc is a separate step, and a publish — write access, sync,
non-idempotent — rather than part of a build.

**Nothing is transpiled.** TypeScript and JSX in a dependency won't work.

**Not yet run in a browser.** The maps are the right shape on paper and in
tests; module identity across two packages has not been verified against a real
service worker.

## Layout

    src/materialise.ts   walk node_modules, copy packages into the catalog
    src/generate.ts      jspm custom provider + import map generation
    src/cjs.ts           detect entries that cannot load
    src/index.ts         build() and write()
    src/cli.ts           pop
