export type Placement = "catalog" | "local" | "bundle" | "skip";

/** pop.json — how this package wants its dependencies handled. */
export type PopConfig = {
  catalog: string[];
  local: string[];
  bundle: string[];
  skip: string[];
  env?: string[];
};

export class ConfigError extends Error {}

/**
 * `@automerge/*` and friends are provided by the runtime, not a catalog, so
 * they are skipped unless pop.json lists them somewhere else.
 */
const DEFAULT_SKIP = [
  "@automerge/*",
  "@keyhive/*",
  "@inkandswitch/patchwork-*",
];

export const EMPTY: PopConfig = { catalog: [], local: [], bundle: [], skip: [] };

const POP_JSON = `pop.json:

  {
    "imports": {
      "catalog": ["solid-js", "@codemirror/*"],
      "skip": ["provided-by-the-page"]
    }
  }`;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The catalog url lives in package.json because patchwork reads it at load
 * time; everything else is pop's business and lives in pop.json.
 */
export function readCatalog(pkgJson: Record<string, any>): string | undefined {
  const patchwork = pkgJson.patchwork;
  if (patchwork === undefined) return undefined;
  if (!isObject(patchwork)) {
    throw new ConfigError(`package.json "patchwork" must be an object`);
  }
  const { catalog } = patchwork;
  if (catalog === undefined) return undefined;
  if (typeof catalog !== "string") {
    throw new ConfigError(
      `package.json patchwork.catalog must be an automerge: url`
    );
  }
  return catalog;
}

export function requireCatalog(catalog: string | undefined): string {
  if (!catalog) {
    throw new ConfigError(
      `pop needs a catalog. In package.json:\n\n` +
        `  "patchwork": { "catalog": "automerge:<doc-url>" }\n\n` +
        `or run \`pop init\`.`
    );
  }
  if (!catalog.startsWith("automerge:")) {
    throw new ConfigError(
      `package.json patchwork.catalog must be an automerge: url, got ${JSON.stringify(catalog)}`
    );
  }
  return catalog;
}

function patterns(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new ConfigError(
      `imports.${field} in pop.json must be an array of package names,` +
        ` e.g. ["lodash", "@scope/*"]`
    );
  }
  return value as string[];
}

/** Everything about imports sits under one key, leaving room for others. */
export function readPopConfig(json: unknown): PopConfig {
  if (json === undefined) return EMPTY;
  if (!isObject(json)) {
    throw new ConfigError(`pop.json must be an object.\n\n  ${POP_JSON}`);
  }
  const imports = json.imports ?? {};
  if (!isObject(imports)) {
    throw new ConfigError(
      `pop.json "imports" must be an object.\n\n  ${POP_JSON}`
    );
  }
  return {
    catalog: patterns(imports.catalog, "catalog"),
    local: patterns(imports.local, "local"),
    bundle: patterns(imports.bundle, "bundle"),
    skip: patterns(imports.skip, "skip"),
    env: imports.env as string[] | undefined,
  };
}

/** The package a bare specifier belongs to. Undefined if it isn't bare. */
export function packageName(specifier: string): string | undefined {
  if (
    !specifier ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.includes(":")
  ) {
    return undefined;
  }
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/**
 * A skipped package is never materialised, so a catalogued package importing
 * one has nothing to resolve to. It isn't ours to resolve — the page provides
 * it — so the specifier is left alone rather than failing the build.
 */
export function isProvided(specifier: string, config: PopConfig): boolean {
  if (specifier.startsWith("node:")) return true;
  const name = packageName(specifier);
  return name !== undefined && placementFor(name, config) === "skip";
}

/** `automerge:abc` -> `/automerge%3Aabc/` */
export function catalogPath(catalog: string): string {
  return `/${encodeURIComponent(catalog)}/`;
}

function matches(pattern: string, name: string): boolean {
  if (pattern === name) return true;
  if (!pattern.endsWith("*")) return false;
  return name.startsWith(pattern.slice(0, -1));
}

export function placementFor(name: string, config: PopConfig): Placement {
  const rules: [string, Placement][] = [
    ...DEFAULT_SKIP.map((p) => [p, "skip"] as [string, Placement]),
    ...config.catalog.map((p) => [p, "catalog"] as [string, Placement]),
    ...config.local.map((p) => [p, "local"] as [string, Placement]),
    ...config.bundle.map((p) => [p, "bundle"] as [string, Placement]),
    ...config.skip.map((p) => [p, "skip"] as [string, Placement]),
  ];
  // Longest pattern wins, so an exact name beats a wildcard, and a rule from
  // pop.json beats a default of the same length.
  // Sharing is the exception: a package goes into the catalog only when
  // pop.json asks it to. Everything else is the bundler's to inline.
  let best: Placement = "bundle";
  let length = -1;
  for (const [pattern, placement] of rules) {
    if (matches(pattern, name) && pattern.length >= length) {
      best = placement;
      length = pattern.length;
    }
  }
  return best;
}
