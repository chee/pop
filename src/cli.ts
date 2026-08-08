#!/usr/bin/env node
import { parseArgs } from "node:util";
import { join, resolve } from "node:path";
import { build, write } from "./index.ts";

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    catalog: { type: "string" },
    "catalog-path": { type: "string" },
    "dry-run": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  console.log(`pop — build a patchwork catalog

  pop [--root .] [--catalog ./catalog] [--catalog-path /automerge%3A<id>/]

Materialises this package's dependency graph into a catalog directory, then
emits two maps: imports.json for the package, scopes.json for the catalog.
A catalog contributes scopes only — never global imports.

  --catalog-path  the catalog's URL once published (default /catalog/)
  --dry-run       print the maps, write nothing`);
  process.exit(0);
}

const root = resolve(values.root ?? process.cwd());
const catalogDir = resolve(values.catalog ?? join(root, "catalog"));
const catalogPath = values["catalog-path"] ?? "/catalog/";

const result = await build({ root, catalogDir, catalogPath });

if (values["dry-run"]) {
  console.log(JSON.stringify(result, null, 2));
} else {
  await write(result, { root, catalogDir });
}

const scopeCount = Object.keys(result.scopes).length;
console.log(`pop: ${result.targets.length} target(s), ${result.added.length} added to the catalog`);
for (const key of result.added) console.log(`  + ${key}`);
console.log(`  imports.json: ${Object.keys(result.imports).length} entries`);
console.log(`  scopes.json:  ${scopeCount} scope(s)`);

if (result.commonjs.length) {
  console.warn(
    `\npop: ${result.commonjs.length} entr${result.commonjs.length === 1 ? "y is" : "ies are"} CommonJS. ` +
      `They will not load in a browser, and their dependencies are not in the map:`
  );
  for (const entry of result.commonjs) console.warn(`  ! ${entry}`);
}
