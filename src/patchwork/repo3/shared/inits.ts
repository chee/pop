/**
 * What the stack's init functions are in a module lent to a repo 3 tool: they
 * wait for the tray's wasm, and start nothing. Starting a wasm module again
 * would replace its memory under every document the tray has open.
 */

import { ready } from "../wasm.ts";

/** automerge's `initializeWasm`: the wasm given is ignored. */
export const initializeWasm = (_wasm?: unknown): Promise<void> => ready();

/** automerge's `initializeBase64Wasm`: the wasm given is ignored. */
export const initializeBase64Wasm = (_wasm?: unknown): Promise<void> => ready();

/**
 * wasm-bindgen's `initSync`, for keyhive and subduction. It can't wait, and
 * by the time a module that imports this has loaded, the wasm has started.
 */
export const initSync = (_module?: unknown): void => {};

/** wasm-bindgen's default async init, for keyhive and subduction. */
export default function init(_module?: unknown): Promise<void> {
  return ready();
}
