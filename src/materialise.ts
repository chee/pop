import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, extname, join, posix, resolve } from "node:path";
import { placementFor, type PopConfig, type Placement } from "./config.ts";
import { isCommonJs, transpileCommonJs } from "./transpile.ts";

export type Pkg = {
  name: string;
  version: string;
  dir: string;
  placement: Placement;
};

export type File = { content: string | Uint8Array; mimeType: string };
export type Files = Map<string, File>;

export const MIME: Record<string, string> = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".css": "text/css",
  ".map": "application/json",
  ".ts": "text/typescript",
  ".wat": "text/plain",
};

const TEXT = new Set([".js", ".mjs", ".cjs", ".json", ".css", ".map", ".ts"]);

export function mimeFor(path: string): string {
  return MIME[extname(path)] ?? "application/octet-stream";
}

export async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf-8"));
}

export async function findPackage(
  name: string,
  fromDir: string
): Promise<string | undefined> {
  let dir = resolve(fromDir);
  while (true) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpath(candidate);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function isResolvable(spec: string): boolean {
  return !spec.startsWith("automerge:") && !spec.startsWith("link:");
}

/**
 * Walk the dependency graph, keyed by name@version so two versions are two
 * entries.
 *
 * Only `catalog` and `local` dependencies are roots. A `bundle` one — the
 * default — is the bundler's to inline, and a `skip` one is the page's, so
 * neither is materialised. But whatever a root *needs* is materialised
 * regardless of how it is listed: a catalogued package that can't resolve its
 * own imports is no use to anyone. That is what the placement travels down the
 * queue for, and why catalog wins when a package is reached both ways.
 */
export async function collect(
  rootDir: string,
  config: PopConfig
): Promise<Map<string, Pkg>> {
  const found = new Map<string, Pkg>();
  const root = await readJson(join(rootDir, "package.json"));
  const queue = Object.entries((root.dependencies ?? {}) as Record<string, string>)
    .filter(([, spec]) => isResolvable(spec))
    .map(([name]) => ({ name, from: rootDir, carried: placementFor(name, config) }))
    .filter(({ carried }) => carried === "catalog" || carried === "local");

  while (queue.length) {
    const { name, from, carried } = queue.shift()!;
    const dir = await findPackage(name, from);
    if (!dir) continue;

    const pkg = await readJson(join(dir, "package.json"));
    if (typeof pkg.version !== "string") continue;
    const key = `${pkg.name}@${pkg.version}`;

    // A package reached from a catalogued one is catalogued, however it is
    // listed: the package that needs it has to be able to resolve it.
    const own = placementFor(pkg.name, config);
    const placement: Placement =
      own === "catalog" || carried === "catalog" ? "catalog" : "local";

    // Seen already, and not being promoted out of the build directory into the
    // catalog — in which case its subtree is walked again to follow it.
    const already = found.get(key);
    if (already && (already.placement === placement || already.placement === "catalog")) {
      continue;
    }

    found.set(key, {
      name: pkg.name,
      version: pkg.version,
      dir,
      placement,
    });

    const deps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.optionalDependencies ?? {}),
      ...(pkg.peerDependencies ?? {}),
    } as Record<string, string>;
    for (const [dep, spec] of Object.entries(deps)) {
      if (!isResolvable(spec)) continue;
      if (placementFor(dep, config) === "skip") continue;
      queue.push({ name: dep, from: dir, carried: placement });
    }
  }
  return found;
}

async function* walkFiles(dir: string, prefix = ""): AsyncGenerator<string> {
  for (const entry of await readdir(dir)) {
    if (entry === "node_modules" || entry === ".bin" || entry === ".git") continue;
    const full = join(dir, entry);
    const rel = prefix ? posix.join(prefix, entry) : entry;
    if ((await stat(full)).isDirectory()) yield* walkFiles(full, rel);
    else yield rel;
  }
}

/**
 * Read every package into memory under `<name>@<version>/<path>`, converting
 * CommonJS entries to ES modules as we go. Nothing touches disk: the catalog is
 * a document, not a directory.
 */
export async function materialise(
  packages: Map<string, Pkg>
): Promise<{ files: Files; transpiled: string[] }> {
  const files: Files = new Map();
  const transpiled: string[] = [];

  for (const [key, pkg] of packages) {
    const externals = Object.keys({
      ...((await readJson(join(pkg.dir, "package.json"))).dependencies ?? {}),
      ...((await readJson(join(pkg.dir, "package.json"))).peerDependencies ?? {}),
    });

    for await (const rel of walkFiles(pkg.dir)) {
      const source = join(pkg.dir, rel);
      const ext = extname(rel);
      const target = posix.join(key, rel);

      if (ext === ".js" || ext === ".cjs") {
        if (await isCommonJs(source)) {
          try {
            const built = await transpileCommonJs(pkg.dir, source, externals);
            files.set(target, { content: built.code, mimeType: "text/javascript" });
            transpiled.push(target);
            continue;
          } catch {
            // fall through and ship the original; the CJS report will flag it
          }
        }
      }

      const content = TEXT.has(ext)
        ? await readFile(source, "utf-8")
        : new Uint8Array(await readFile(source));
      files.set(target, { content, mimeType: mimeFor(rel) });
    }
  }

  return { files, transpiled };
}

/**
 * Split `@scope/name@1.0.0/dist/x.js` into its package key and the rest. A
 * scoped name has a slash in it, so the first segment is not the package.
 */
export function splitPackage(path: string): [key: string, rest: string] {
  const segments = path.split("/");
  const depth = segments[0].startsWith("@") ? 2 : 1;
  return [segments.slice(0, depth).join("/"), segments.slice(depth).join("/")];
}

export function contents(files: Files): Record<string, string[]> {
  const available: Record<string, string[]> = {};
  const seen = new Set<string>();
  for (const path of files.keys()) {
    const [key] = splitPackage(path);
    if (seen.has(key)) continue;
    seen.add(key);
    const at = key.lastIndexOf("@");
    if (at <= 0) continue;
    (available[key.slice(0, at)] ??= []).push(key.slice(at + 1));
  }
  return available;
}
