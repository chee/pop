import http from "node:http";
import { Generator } from "@jspm/generator";
import semver from "semver";
import { contents, type Files } from "./materialise.ts";

export type Maps = {
  imports: Record<string, string>;
  scopes: Record<string, Record<string, string>>;
};

/** jspm fetches everything it traces, so the in-memory catalog is served to it. */
async function serve(files: Files) {
  const server = http.createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]).replace(/^\//, "");
    const file = files.get(path);
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": file.mimeType }).end(file.content);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as { port: number };
  return { origin: `http://127.0.0.1:${port}/`, close: () => server.close() };
}

function provider(
  origin: string,
  available: Record<string, string[]>,
  pinned: Record<string, string>
) {
  return {
    ownsUrl: (url: string) => url.startsWith(origin),
    pkgToUrl: (pkg: { name: string; version: string }) =>
      `${origin}${pkg.name}@${pkg.version}/` as `${string}/`,
    parseUrlPkg(url: string) {
      if (!url.startsWith(origin)) return null;
      const rest = url.slice(origin.length);
      const seg = rest
        .split("/")
        .slice(0, rest.startsWith("@") ? 2 : 1)
        .join("/");
      const at = seg.lastIndexOf("@");
      if (at <= 0) return null;
      return { registry: "npm", name: seg.slice(0, at), version: seg.slice(at + 1) };
    },
    // `local` packages take the version this project installed. Everything else
    // takes whatever the catalog already holds, so packages converge instead of
    // each pinning its own copy.
    async resolveLatestTarget(target: { name: string; range?: unknown }) {
      const versions = available[target.name];
      if (!versions?.length) return null;
      const local = pinned[target.name];
      if (local && versions.includes(local)) {
        return { registry: "npm", name: target.name, version: local };
      }
      const range = String(target.range ?? "*");
      const version =
        semver.maxSatisfying(versions, range, { includePrerelease: true }) ??
        semver.rsort(versions.slice())[0];
      return { registry: "npm", name: target.name, version };
    },
  };
}

export async function generate(
  files: Files,
  targets: string[],
  catalogPath: string,
  env: string[],
  pinned: Record<string, string> = {},
  ignore: (specifier: string) => boolean = () => false
): Promise<Maps> {
  if (!targets.length) return { imports: {}, scopes: {} };
  const { origin, close } = await serve(files);
  try {
    const generator = new Generator({
      mapUrl: origin,
      rootUrl: origin,
      defaultProvider: "catalog",
      customProviders: { catalog: provider(origin, contents(files), pinned) },
      env,
      ignore: (specifier: string) => ignore(specifier),
    });
    await generator.install(targets);
    return reroot(generator.getMap() as Maps, catalogPath);
  } finally {
    close();
  }
}

function reroot(map: Maps, catalogPath: string): Maps {
  const prefix = catalogPath.endsWith("/") ? catalogPath : `${catalogPath}/`;
  const at = (url: string) => (url.startsWith("/") ? prefix + url.slice(1) : url);
  const values = (o: Record<string, string> = {}) =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, at(v)]));
  return {
    imports: values(map.imports),
    scopes: Object.fromEntries(
      Object.entries(map.scopes ?? {}).map(([scope, imports]) => [
        at(scope),
        values(imports),
      ])
    ),
  };
}
