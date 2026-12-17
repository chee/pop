/**
 * Bare imports in a repo 3 package's JavaScript, rewritten to the URLs its
 * import map scope would give them, before the tray hands the file over.
 *
 * The scopes the tray injects (catalogs.ts) don't reach everywhere: a module
 * worker has no import map at all, a rule for a name already resolved under
 * a path is dropped when maps merge, and a module the page imported before
 * the tray had injected its scope keeps what it got. A file whose bare names
 * are already URLs needs none of that.
 *
 * es-module-lexer's pure-JS build, so no more wasm. It sees static imports
 * and re-exports and `import("literal")`; not `import(expression)` or
 * `import.meta.resolve`, which are left to the import map.
 */

import { parse } from "es-module-lexer/js";

export type Imports = Record<string, string>;

/** Not `./`, `../`, `/`, or a URL: the kind of specifier an import map maps. */
export function isBare(specifier: string): boolean {
  return !/^(\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(specifier);
}

/** Resolve one bare specifier against `imports` as an import map would. */
export function resolveBare(specifier: string, imports: Imports): string | undefined {
  if (Object.hasOwn(imports, specifier)) return imports[specifier];
  let prefix: string | undefined;
  for (const key of Object.keys(imports)) {
    if (!key.endsWith("/") || !specifier.startsWith(key)) continue;
    if (!prefix || key.length > prefix.length) prefix = key;
  }
  if (!prefix || !imports[prefix].endsWith("/")) return undefined;
  return imports[prefix] + specifier.slice(prefix.length);
}

/** Every address in `imports` made absolute, against the page's base. */
export function absolute(imports: Record<string, unknown>, base: string): Imports {
  const out: Imports = {};
  for (const [specifier, address] of Object.entries(imports)) {
    if (typeof address !== "string") continue;
    try {
      out[specifier] = new URL(address, base).href;
    } catch {
      // not an address an import map would take either
    }
  }
  return out;
}

/**
 * The scope of a scopes.json (keyed `/<doc>/<path>/`) that covers `path`
 * inside the same doc: the longest. Matched on the path within the doc, so a
 * scope written for the bare doc covers the heads-pinned one too.
 */
export function scopeFor(
  scopes: Record<string, unknown>,
  path: string,
): Record<string, unknown> | undefined {
  let best: { inner: string; imports: Record<string, unknown> } | undefined;
  for (const [key, imports] of Object.entries(scopes)) {
    if (typeof imports !== "object" || imports === null) continue;
    let pathname: string;
    try {
      pathname = new URL(key, "https://scope.invalid").pathname;
    } catch {
      continue;
    }
    const inner = pathname.split("/").slice(2).join("/");
    if (!path.startsWith(inner)) continue;
    if (!best || inner.length > best.inner.length) {
      best = { inner, imports: imports as Record<string, unknown> };
    }
  }
  return best?.imports;
}

export type Rewrite = {
  code: string;
  /** Each specifier rewritten, and to what. */
  rewritten: Array<[string, string]>;
  /** Bare specifiers nothing maps, left for the import map to fail on. */
  unmapped: string[];
};

/** `source` with its bare imports resolved through `imports`. */
export function rewriteImports(source: string, imports: Imports): Rewrite {
  const [found] = parse(source);
  const rewritten: Array<[string, string]> = [];
  const unmapped: string[] = [];
  let code = "";
  let at = 0;
  for (const entry of found) {
    // 1 static import or export … from, 2 import(): the rest (import.meta,
    // source phase imports) have no specifier to map
    if ((entry.t !== 1 && entry.t !== 2) || entry.n === undefined) continue;
    const specifier = entry.n;
    if (!isBare(specifier)) continue;
    const url = resolveBare(specifier, imports);
    if (!url) {
      unmapped.push(specifier);
      continue;
    }
    // a static specifier's span is inside its quotes, a dynamic one's takes
    // them in: either way the quotes are replaced too, with double ones
    const [start, end] = entry.t === 1 ? [entry.s - 1, entry.e + 1] : [entry.s, entry.e];
    code += source.slice(at, start) + JSON.stringify(url);
    at = end;
    rewritten.push([specifier, url]);
  }
  return { code: code + source.slice(at), rewritten, unmapped };
}
