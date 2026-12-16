/**
 * The automerge-repo 3 stack, lent to repo 3 tools.
 *
 * The page's import map gives every module automerge-repo 2. A tool published
 * into repo 3 wants repo 3, and wants the tray's: the same Repo class as
 * `window.__repo`, on wasm already started. So the tool ships a module per
 * package (shared/), each the package's slim build waiting on the tray's wasm,
 * and each long-id package's paths get scopes mapping the bare names to them.
 *
 * The main entries and the slim ones are the same module here. The main ones
 * would start the wasm themselves, and the init functions the slim ones export
 * would start it again, so neither does: they wait for the tray's.
 *
 * This file is in the tray's eager bundle, so it imports none of the stack.
 */

/** Each file the tool ships in shared/'s place, and the names it answers to. */
export const SHARED: Record<string, string[]> = {
  "shared-automerge-repo.js": [
    "@automerge/automerge-repo",
    "@automerge/automerge-repo/slim",
  ],
  "shared-automerge-repo-sedimentree.js": [
    "@automerge/automerge-repo/sedimentree",
  ],
  "shared-automerge-repo-sedimentree-automerge.js": [
    "@automerge/automerge-repo/sedimentree/automerge",
  ],
  "shared-automerge.js": ["@automerge/automerge", "@automerge/automerge/slim"],
  "shared-automerge-repo-keyhive.js": ["@automerge/automerge-repo-keyhive"],
  "shared-automerge-repo-subduction.js": ["@automerge/automerge-repo-subduction"],
  "shared-automerge-repo-subduction-network-websocket.js": [
    "@automerge/automerge-repo-subduction-network-websocket",
  ],
  "shared-automerge-repo-subduction-storage-indexeddb.js": [
    "@automerge/automerge-repo-subduction-storage-indexeddb",
  ],
  "shared-keyhive.js": ["@keyhive/keyhive", "@keyhive/keyhive/slim"],
  "shared-subduction.js": ["@automerge/subduction", "@automerge/subduction/slim"],
};

/**
 * The bare names mapped to the tool's files. They sit beside the module this
 * is bundled into (the build keeps the tool flat), so they resolve from here.
 */
export function repo3Imports(base: string | URL = import.meta.url): Record<string, string> {
  const imports: Record<string, string> = {};
  for (const [file, specifiers] of Object.entries(SHARED)) {
    const url = new URL(`./${file}`, base).href;
    for (const specifier of specifiers) imports[specifier] = url;
  }
  return imports;
}

/**
 * `imports` with the repo 3 stack's names taken over. Ours win over what a
 * package or catalog maps them to: a second copy of the stack is a second,
 * unstarted wasm and a Repo class `window.__repo` isn't an instance of.
 */
export function withRepo3(
  imports: Record<string, unknown> | undefined,
  repo3: Record<string, string> = repo3Imports(),
): Record<string, unknown> {
  return { ...imports, ...repo3 };
}

/** Every scope of a long-id catalog's scopes.json, and the catalog as a whole. */
export function scopesWithRepo3(
  scopes: Record<string, unknown>,
  catalogPath: string,
  repo3: Record<string, string> = repo3Imports(),
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [scope, imports] of Object.entries(scopes)) {
    out[scope] = withRepo3(
      typeof imports === "object" && imports !== null
        ? imports as Record<string, unknown>
        : undefined,
      repo3,
    );
  }
  out[catalogPath] = withRepo3(
    out[catalogPath] as Record<string, unknown> | undefined,
    repo3,
  );
  return out;
}
