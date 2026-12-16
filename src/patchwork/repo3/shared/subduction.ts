/** `@automerge/subduction` and `/slim`, on the tray's wasm. */
import { ready } from "../wasm.ts";
export * from "@automerge/subduction/slim";
export { default, initSync } from "./inits.ts";
await ready();
