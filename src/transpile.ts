import { build } from "esbuild";
import { init as initCjs, parse as parseCjs } from "cjs-module-lexer";
import { init as initEsm, parse as parseEsm } from "es-module-lexer";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";

export type Built = { path: string; code: string };

let ready: Promise<unknown> | undefined;
function lexers() {
  return (ready ??= Promise.all([initCjs(), initEsm]));
}

export async function isCommonJs(file: string): Promise<boolean> {
  try {
    const source = await readFile(file, "utf-8");
    await lexers();
    const [imports, exports] = parseEsm(source);
    if (exports.length || imports.length) return false;
    return /(^|[^.\w$])(require\s*\(|module\.exports|exports\.[A-Za-z_$])/.test(
      source
    );
  } catch {
    return false;
  }
}

/**
 * esbuild turns a `require()` of an external package into a `__require()` call
 * that throws at runtime — it can't hoist a call-position require into a static
 * import. Since the externals are known up front, they're imported statically
 * in a banner and `__require` becomes a lookup over them.
 */
export const MARKER = "// pop:esm";

function requireShim(externals: string[]): string {
  if (!externals.length) {
    return `${MARKER}\nconst __require = (id) => { throw new Error("pop: unexpected require(" + id + ")") };`;
  }
  const lines = externals.map(
    (name, i) => `import * as __pop${i} from ${JSON.stringify(name)};`
  );
  const entries = externals
    .map((name, i) => `${JSON.stringify(name)}: __pop${i}`)
    .join(", ");
  return [
    MARKER,
    ...lines,
    `const __popExternals = { ${entries} };`,
    `const __require = (id) => {`,
    `  const ns = __popExternals[id];`,
    `  if (!ns) throw new Error("pop: " + id + " is not an external of this package");`,
    `  return ns.default !== undefined && ns.__esModule !== true ? ns.default : ns;`,
    `};`,
  ].join("\n");
}

/**
 * A CJS module bundled to ESM only gets a default export. Node's own interop
 * uses cjs-module-lexer to find the named ones; do the same so
 * `import { enable } from "debug"` works.
 */
async function namedExports(entryFile: string): Promise<string[]> {
  await lexers();
  try {
    const source = await readFile(entryFile, "utf-8");
    const { exports } = parseCjs(source) as { exports: string[] };
    return exports.filter(
      (name: string) =>
        name !== "default" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
    );
  } catch {
    return [];
  }
}

/**
 * Convert one CommonJS entry point into an ES module, keeping the package's own
 * dependencies bare so the catalog's scopes resolve them.
 */
export async function transpileCommonJs(
  pkgDir: string,
  entryFile: string,
  externals: string[]
): Promise<Built> {
  const named = await namedExports(entryFile);

  const result = await build({
    entryPoints: [entryFile],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    external: externals,
    write: false,
    logLevel: "silent",
    banner: { js: requireShim(externals) },
    footer: {
      js: named.length
        ? `const { ${named.join(", ")} } = __popDefault;\nexport { ${named.join(", ")} };`
        : "",
    },
    define: { "process.env.NODE_ENV": '"production"' },
  });

  let code = result.outputFiles[0].text;

  // esbuild's own `__require` fallback would shadow the banner's.
  code = code.replace(
    /var __require = \/\* @__PURE__ \*\/ \(\(x\) =>[\s\S]*?\}\);\n/,
    ""
  );

  if (named.length) {
    code = code.replace(
      /export default ([^\n;]+);/,
      "const __popDefault = $1;\nexport default __popDefault;"
    );
  }

  return { path: relative(pkgDir, entryFile), code };
}
