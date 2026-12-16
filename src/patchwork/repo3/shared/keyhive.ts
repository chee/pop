/** `@keyhive/keyhive` and `/slim`, on the tray's wasm. */
import { ready } from "../wasm.ts";
export * from "@keyhive/keyhive/slim";
export { default, initSync } from "./inits.ts";
await ready();
