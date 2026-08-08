#!/usr/bin/env node
import process from "node:process";
import { parseArgs } from "node:util";
import { resolve, join } from "node:path";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { build, writeImports, writeCatalog, push } from "./index.ts";
import { ConfigError } from "./config.ts";
import {
  DEFAULT_SYNC_SERVER,
  catalogVersions,
  checkCatalog,
  createCatalog,
} from "./push.ts";
import { conflicts, pull, type Conflict } from "./pull.ts";
import { readCatalog, requireCatalog } from "./config.ts";
import { undeclared } from "./imports.ts";
import { bold, cyan, dim, green, red, yellow } from "./colour.ts";
import { copyPackage } from "./stage.ts";
import { weasel } from "./weasel.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    root: { type: "string" },
    out: { type: "string" },
    "sync-server": { type: "string" },
    mine: { type: "boolean" },
    theirs: { type: "boolean" },
    force: { type: "boolean", short: "f" },
    help: { type: "boolean", short: "h" },
  },
});

const [group, command] = positionals[0] === "cat" || positionals[0] === "catalog"
  ? [positionals[0], positionals[1]]
  : [undefined, positionals[0]];

if (positionals.join(" ") === "goes the weasel") {
  console.log(weasel());
  process.exit(0);
}

const COMMANDS = `pop — patchwork catalogs

  pop cat init [url]  create a catalog, or join one, and record it
                      in package.json
  pop cat down        set dependencies to the versions the catalog holds
  pop cat pack        build the catalog and stage it, without sending it
  pop cat up          pack it, then send it to the sync server

"catalog" works anywhere "cat" does.`;

const MENU = `${COMMANDS}

  pop help            the above, plus how to configure it`;

const HELP = `${COMMANDS}

  --root <dir>         the package to work on (default: cwd)
  --out <dir>          pack: stage somewhere other than a temp directory
  --force, -f          init: replace a catalog this package already names
  --mine               up: on a version clash, overwrite the catalog
  --theirs             up: on a version clash, take the catalog's version
  --sync-server <url>  default ${DEFAULT_SYNC_SERVER}

The catalog url lives in package.json, because patchwork reads it at load time:

  "patchwork": { "catalog": "automerge:<doc-url>" }

Everything else is pop's business, and lives in pop.json:

  {
    "catalog": {
      "local": ["fussy-lib"],
      "skip": ["provided-by-the-page"]
    }
  }

Every dependency is shared through the catalog unless pop.json says otherwise:

  share  (the default) the version the catalog already holds wins
  local  this package's own version, resolved for it alone
  skip   provided by the runtime; not catalogued, left bare

@automerge/*, @keyhive/* and @inkandswitch/patchwork-* are skipped by default;
name one under "share" to catalogue it anyway.

up writes imports.json where package.json exports it, and adds the export if
it is missing. pack touches nothing you own: it stages a copy of the package,
with its imports.json, next to the catalog.`;

if (values.help || command === "help") {
  console.log(HELP);
  process.exit(0);
}

if (!command) {
  console.log(MENU);
  process.exit(0);
}

const KNOWN = ["init", "down", "pack", "up"];
if (!group) {
  const hint = KNOWN.includes(command)
    ? ` — did you mean \`pop cat ${command}\`?`
    : " — try `pop help`";
  console.error(`${red("pop:")} no such command ${bold(command)}${hint}`);
  process.exit(1);
}
if (!KNOWN.includes(command)) {
  console.error(
    `${red("pop:")} no such catalog command ${bold(command ?? "")} — try \`pop help\``
  );
  process.exit(1);
}

const root = resolve(values.root ?? process.cwd());

if (command === "init") {
  const pkgPath = join(root, "package.json");
  let pkg: Record<string, any>;
  try {
    pkg = JSON.parse(await readFile(pkgPath, "utf-8"));
  } catch {
    console.error(`${red("pop:")} no package.json in ${cyan(root)}`);
    process.exit(1);
  }

  const existing = pkg.patchwork?.catalog;
  if (existing && !values.force) {
    console.error(
      `${red("pop:")} ${pkg.name ?? "this package"} already uses ${cyan(existing)}`
    );
    console.error(`     \`pop init --force\` to point it at a new one`);
    process.exit(1);
  }

  const given = positionals[2];
  let url: string;
  if (given) {
    const { packages } = await checkCatalog(given, values["sync-server"]);
    url = given;
    console.log(
      `${bold("pop:")} joined ${cyan(url)}` +
        ` (${packages} package${packages === 1 ? "" : "s"} already in it)`
    );
  } else {
    url = await createCatalog(values["sync-server"]);
    console.log(`${bold("pop:")} created ${green(url)}`);
  }

  pkg.patchwork = { ...(pkg.patchwork ?? {}), catalog: url };
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  if (existing) {
    // The old catalog is not deleted — other packages may still name it, and
    // this one's imports.json still points into it until the next pack.
    console.log(dim(`     replacing ${existing}, which still exists`));
  }
  console.log(dim(`     recorded in ${pkgPath}`));
  process.exit(0);
}

if (command === "down") {
  const pkgPath = join(root, "package.json");
  const pkg = JSON.parse(await readFile(pkgPath, "utf-8"));
  const catalog = requireCatalog(readCatalog(pkg));

  const versions = await catalogVersions(catalog, values["sync-server"]);
  const { changes, incompatible } = pull(pkg.dependencies ?? {}, versions);

  for (const { name, from, to } of changes) {
    pkg.dependencies[name] = to;
    console.log(`  ${name}  ${dim(from)} ${dim("->")} ${green(to)}`);
  }
  for (const { name, range, available } of incompatible) {
    console.warn(
      `  ${yellow("!")} ${name}  ${range} matches nothing in the catalog` +
        ` (has ${available.join(", ")})`
    );
  }

  if (changes.length) {
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    console.log(
      `${bold("pop:")} pinned ${changes.length} dependenc${changes.length === 1 ? "y" : "ies"};` +
        ` install to pick them up`
    );
  } else {
    console.log(`${bold("pop:")} already on the catalog's versions`);
  }
  process.exit(0);
}

/**
 * Which side wins each clash. Only versions the catalog holds can be taken —
 * taking one means changing package.json and reinstalling, so it ends the run.
 */
async function settle(
  clashes: Conflict[]
): Promise<{ name: string; version: string }[]> {
  const taking: { name: string; version: string }[] = [];
  console.log(
    `\n${yellow("pop:")} ${clashes.length} version(s) differ from the catalog:\n`
  );
  for (const { name, mine, theirs } of clashes) {
    console.log(
      `  ${bold(name)}  you have ${mine.join(", ")}, the catalog has` +
        ` ${theirs.join(", ")}`
    );
  }
  console.log("");

  for (const { name, mine, theirs } of clashes) {
    const catalogued = theirs[theirs.length - 1];
    let choice: string;
    if (values.mine) choice = "m";
    else if (values.theirs) choice = "c";
    else if (!Deno.stdin.isTerminal()) {
      console.error(
        `pop: run with --mine to overwrite the catalog, or --theirs to take` +
          ` its version`
      );
      process.exit(1);
    } else {
      choice =
        (prompt(
          `  ${name}: [c]atalog keeps ${catalogued}, or [m]ine wins with ${mine.join(", ")}?`,
          "c"
        ) ?? "c").trim().toLowerCase().slice(0, 1);
    }
    if (choice === "m") continue;
    taking.push({ name, version: catalogued });
  }
  return taking;
}

let result;
try {
  result = await build({ root });
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}

console.log(
  `${bold("pop:")} ${result.targets.length} target(s), ${result.packages.size}` +
    ` package(s) in the catalog`
);
if (result.skipped.length)
  console.log(dim(`  skipped: ${result.skipped.join(", ")}`));
if (result.transpiled.length)
  console.log(dim(`  transpiled ${result.transpiled.length} CommonJS file(s)`));
console.log(`  re-exporters: ${bold(result.reexporters.length)}`);
console.log(`  imports.json: ${bold(Object.keys(result.imports).length)} entries`);
console.log(`  scopes:       ${bold(Object.keys(result.scopes).length)}`);
console.log(`  docs:         ${bold(result.docs)}`);

if (result.commonjs.length) {
  console.warn(
    `\n${yellow("pop:")} ${result.commonjs.length} entr(y/ies) are still` +
      ` CommonJS and will not load:`
  );
  for (const entry of result.commonjs) console.warn(`  ${yellow("!")} ${entry}`);
}

if (command === "pack") {
  // Nothing in your working tree changes: the copy is the thing to look at.
  const stage = values.out
    ? resolve(values.out)
    : await mkdtemp(join(tmpdir(), "pop-"));
  const staged = join(stage, "package");

  const files = await copyPackage(root, staged);
  const { at, added } = await writeImports(result, staged);
  await writeCatalog(result, join(stage, "catalog"));

  console.log(`  staged in ${cyan(stage)}`);
  console.log(`    ${bold("package/")}  ${files} file(s), plus ${at}`);
  console.log(`    ${bold("catalog/")}  the catalog, flattened`);
  if (added) console.warn(`\n${yellow("pop:")} ${undeclared(at)}`);
  console.log(dim("  packed; not sent"));
  process.exit(0);
}

const { at, added } = await writeImports(result, root);
console.log(`  wrote ${cyan(at)}`);
if (added) console.log(dim(`  added "./imports.json" to package.json exports`));

const syncServer = values["sync-server"] ?? DEFAULT_SYNC_SERVER;

const clashes = conflicts(
  result.outgoing,
  await catalogVersions(result.catalog, syncServer)
);
if (clashes.length) {
  const taking = await settle(clashes);
  if (taking.length) {
    const pkgPath = join(root, "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf-8"));
    for (const { name, version } of taking) {
      pkg.dependencies[name] = version;
      console.log(`  ${name}  ${dim("->")} ${green(version)} (the catalog's)`);
    }
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    console.log(
      `${bold("pop:")} took ${taking.length} version(s) from the catalog.` +
        ` Install, then \`pop cat up\` again.`
    );
    process.exit(0);
  }
}

console.log(`  sending to ${cyan(syncServer)}...`);
const { url, packages, reused, docs, unconfirmed, files } = await push(result.catalogTree, {
  catalog: result.catalog,
  syncServer,
  onProgress: (landed, total) =>
    process.stderr.write(`\r  ${landed}/${total} docs landed`),
});
if (docs) process.stderr.write("\r".padEnd(40) + "\r");
console.log(
  `  ${green("sent")} ${docs} doc(s) for ${packages} package(s), ${files}` +
    ` file(s) to ${cyan(url)}` +
    (reused ? dim(`; ${reused} already there`) : "")
);
if (unconfirmed) {
  console.log(
    dim(
      `  ${unconfirmed} doc(s) unconfirmed — the acknowledgement lags, they` +
        ` are normally there anyway`
    )
  );
}
process.exit(0);
