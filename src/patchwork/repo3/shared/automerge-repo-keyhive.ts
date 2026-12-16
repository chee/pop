/** `@automerge/automerge-repo-keyhive`, on the tray's wasm. */
import { ready } from "../wasm.ts";
export * from "@automerge/automerge-repo-keyhive";
/** Its keyhive is the tray's, already started. */
export const initKeyhiveWasm = (): void => {};
await ready();
