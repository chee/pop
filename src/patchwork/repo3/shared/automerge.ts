/** `@automerge/automerge` and `/slim`, on the tray's wasm. */
import { ready } from "../wasm.ts";
export * from "automerge-3/slim";
export { initializeBase64Wasm, initializeWasm } from "./inits.ts";
await ready();
