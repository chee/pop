import http from "node:http";
import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { Generator } from "@jspm/generator";
import semver from "semver";
import { catalogContents } from "./materialise.ts";

export type Maps = {
  imports: Record<string, string>;
  scopes: Record<string, Record<string, string>>;
};

const MIME: Record<string, string> = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".css": "text/css",
};

/**
 * jspm fetches every URL it traces, so the catalog is served locally while the
 * map is generated and the emitted root-relative paths are re-prefixed after.
 */
async function serve(dir: string) {
  const server = http.createServer(async (req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]);
    try {
      const body = await readFile(join(dir, path));
      res
        .writeHead(200, { "content-type": MIME[extname(path)] ?? "text/plain" })
        .end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as { port: number };
  return { origin: `http://127.0.0.1:${port}/`, close: () => server.close() };
}

function catalogProvider(origin: string, available: Record<string, string[]>) {
  return {
    ownsUrl(url: string) {
      return url.startsWith(origin);
    },
    pkgToUrl(pkg: { name: string; version: string }) {
      return `${origin}${pkg.name}@${pkg.version}/` as `${string}/`;
    },
    parseUrlPkg(url: string) {
      if (!url.startsWith(origin)) return null;
      const rest = url.slice(origin.length);
      const scoped = rest.startsWith("@");
      const seg = rest.split("/").slice(0, scoped ? 2 : 1).join("/");
      const at = seg.lastIndexOf("@");
      if (at <= 0) return null;
      return {
        registry: "npm",
        name: seg.slice(0, at),
        version: seg.slice(at + 1),
      };
    },
    // The catalog is the source of truth: prefer a version already in it, so
    // packages converge on one copy instead of each pinning its own.
    async resolveLatestTarget(target: { name: string; range?: unknown }) {
      const versions = available[target.name];
      if (!versions?.length) return null;
      const range = String(target.range ?? "*");
      const match =
        semver.maxSatisfying(versions, range === "*" ? "*" : range, {
          includePrerelease: true,
        }) ?? semver.rsort(versions.slice())[0];
      return { registry: "npm", name: target.name, version: match };
    },
  };
}

export async function generate(
  catalogDir: string,
  targets: string[],
  catalogPath: string,
  env: string[]
): Promise<Maps> {
  const available = await catalogContents(catalogDir);
  const { origin, close } = await serve(catalogDir);
  try {
    const generator = new Generator({
      mapUrl: origin,
      rootUrl: origin,
      defaultProvider: "catalog",
      customProviders: { catalog: catalogProvider(origin, available) },
      env,
    });
    await generator.install(targets);
    return reroot(generator.getMap() as Maps, catalogPath);
  } finally {
    close();
  }
}

/** Root-relative output from the local server becomes catalog-relative. */
function reroot(map: Maps, catalogPath: string): Maps {
  const prefix = catalogPath.endsWith("/") ? catalogPath : `${catalogPath}/`;
  const at = (url: string) =>
    url.startsWith("/") ? prefix + url.slice(1) : url;
  const mapValues = (o: Record<string, string> = {}) =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, at(v)]));
  return {
    imports: mapValues(map.imports),
    scopes: Object.fromEntries(
      Object.entries(map.scopes ?? {}).map(([scope, imports]) => [
        at(scope),
        mapValues(imports),
      ])
    ),
  };
}
