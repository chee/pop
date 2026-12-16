/**
 * The wasm under automerge, subduction and keyhive, fetched rather than
 * inlined. Started at most once per page: starting one again replaces its
 * memory, and every object made before then is lost.
 */

import { initializeWasm } from "automerge-repo-3/slim";
import * as subduction from "@automerge/subduction/slim";
import * as keyhive from "@keyhive/keyhive/slim";

/**
 * Where each wasm module is fetched from. The build copies them into the tool
 * flat, beside the chunk this module is bundled into, so by default they're
 * `./<name>.wasm` from here.
 */
export type WasmSources = {
  automerge: URL | string;
  subduction: URL | string;
  keyhive: URL | string;
};

const siblingWasm = (): WasmSources => ({
  automerge: new URL("./automerge.wasm", import.meta.url),
  subduction: new URL("./subduction.wasm", import.meta.url),
  keyhive: new URL("./keyhive.wasm", import.meta.url),
});

/**
 * wasm-bindgen's `initSync`, which both export but don't declare (subduction's
 * slim wrapper re-exports with `export *`, which drops their async default).
 */
type InitSync = (input: { module: BufferSource }) => unknown;
const initSubduction = (subduction as unknown as { initSync: InitSync }).initSync;
const initKeyhive = (keyhive as unknown as { initSync: InitSync }).initSync;

async function fetchWasm(url: URL | string): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`pop: couldn't fetch ${url}: ${response.status} ${response.statusText}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

let wasm: Promise<void> | undefined;

/**
 * The repo 3 stack's wasm, started once for the page: the tray's node and the
 * modules it lends repo 3 tools (shared/) all wait on this. Fetches all three,
 * then starts them, so no fetch is left behind if one fails.
 */
export function ready(
  sources: WasmSources = siblingWasm(),
  log: (...args: unknown[]) => void = () => {},
): Promise<void> {
  wasm ??= (async () => {
    log(`pop: repo 3 fetching wasm: ${sources.automerge}, ${sources.subduction}, ${sources.keyhive}`);
    const [automerge, subductionBytes, keyhiveBytes] = await Promise.all([
      fetchWasm(sources.automerge),
      fetchWasm(sources.subduction),
      fetchWasm(sources.keyhive),
    ]);
    await initializeWasm(automerge);
    initSubduction({ module: subductionBytes });
    initKeyhive({ module: keyhiveBytes });
    log("pop: repo 3 wasm ready");
  })();
  wasm.catch(() => (wasm = undefined));
  return wasm;
}
