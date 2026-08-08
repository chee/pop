import { cp, mkdir, readFile, readdir, realpath, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type Pkg = { name: string; version: string; dir: string };

export async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf-8"));
}

/**
 * Node resolution, but returning the real path so a walk from inside the
 * package finds pnpm's nested node_modules rather than the root's.
 */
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

export function isCatalogable(spec: string): boolean {
  return !spec.startsWith("automerge:") && !spec.startsWith("link:");
}

/**
 * Walk the dependency graph from a root package.json, keyed by name@version so
 * two versions of the same package are two entries rather than one collision.
 */
export async function collect(rootDir: string): Promise<Map<string, Pkg>> {
  const found = new Map<string, Pkg>();
  const root = await readJson(join(rootDir, "package.json"));
  const queue: { name: string; from: string }[] = Object.entries(
    (root.dependencies ?? {}) as Record<string, string>
  )
    .filter(([, spec]) => isCatalogable(spec))
    .map(([name]) => ({ name, from: rootDir }));

  const seen = new Set<string>();
  while (queue.length) {
    const { name, from } = queue.shift()!;
    const dir = await findPackage(name, from);
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);

    const pkg = await readJson(join(dir, "package.json"));
    if (typeof pkg.version !== "string") continue;
    found.set(`${pkg.name}@${pkg.version}`, {
      name: pkg.name,
      version: pkg.version,
      dir,
    });

    const deps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.optionalDependencies ?? {}),
      ...(pkg.peerDependencies ?? {}),
    } as Record<string, string>;
    for (const [dep, spec] of Object.entries(deps)) {
      if (isCatalogable(spec)) queue.push({ name: dep, from: dir });
    }
  }
  return found;
}

/**
 * Copy each package into `<catalogDir>/<name>@<version>/`. Nested node_modules
 * are dropped: resolution is the import map's job now, not the filesystem's.
 */
export async function materialise(
  packages: Map<string, Pkg>,
  catalogDir: string
): Promise<string[]> {
  const written: string[] = [];
  for (const [key, pkg] of packages) {
    const target = join(catalogDir, key);
    if (existsSync(join(target, "package.json"))) continue;
    await mkdir(target, { recursive: true });
    for (const entry of await readdir(pkg.dir)) {
      if (entry === "node_modules" || entry === ".bin") continue;
      await cp(join(pkg.dir, entry), join(target, entry), {
        recursive: true,
        dereference: true,
      });
    }
    written.push(key);
  }
  return written;
}

export async function catalogContents(
  catalogDir: string
): Promise<Record<string, string[]>> {
  const available: Record<string, string[]> = {};
  if (!existsSync(catalogDir)) return available;
  const walk = async (dir: string, prefix: string) => {
    for (const entry of await readdir(dir)) {
      if (entry.startsWith(".")) continue;
      const full = join(dir, entry);
      if (!(await stat(full)).isDirectory()) continue;
      if (entry.startsWith("@") && !prefix) {
        await walk(full, entry + "/");
        continue;
      }
      const at = entry.lastIndexOf("@");
      if (at <= 0) continue;
      const name = prefix + entry.slice(0, at);
      (available[name] ??= []).push(entry.slice(at + 1));
    }
  };
  await walk(catalogDir, "");
  return available;
}
