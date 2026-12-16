/**
 * The tray's automerge-repo 3 node: a Repo on a KeyhiveBackend (which wraps a
 * SubductionBackend) talking to the staging sync server.
 *
 * It signs as the user: on a keyhive site the page's `window.hive` holds the
 * user's Ed25519 keypair, extractable, and its private scalar is the 32-byte
 * signing key a KeyhiveBackend takes. With no hive on the page it signs as a
 * key of its own, kept in its storage.
 *
 * Public documents work as on the system's alphaville branch (its
 * hub/public-access.ts and hub/public-keys.ts), with the same two keys: a doc
 * is public once an Anyone group is a member of it, and whoever imported that
 * group's published key gets what the key gives. So one node reads what the
 * user can and what anyone can. Keyhive doesn't keep an imported key in its
 * archive, so they're imported on every start, and since the server only
 * learns of an import from the groups' ops, those go to every peer.
 *
 * The tray only reads, so it leaves out what alphaville does for writing:
 * granting the sync server Relay, and joining a public doc's keys before
 * editing it.
 *
 * Everything here is bundled into the tool rather than taken from the page:
 * the page provides automerge-repo 2. The wasm isn't: it's fetched from beside
 * the chunk, see wasm.ts.
 */

import { Repo } from "automerge-repo-3/slim";
import { KeyhiveBackend } from "@automerge/automerge-repo-keyhive";
import { PublishedKey } from "@keyhive/keyhive/slim";
import type { StorageAdapter } from "@automerge/automerge-repo-subduction";
import { WebSocketNetworkAdapter } from "@automerge/automerge-repo-subduction-network-websocket";
import { IndexedDBStorageAdapter } from "@automerge/automerge-repo-subduction-storage-indexeddb";
import { ready as initWasm, type WasmSources } from "./wasm.ts";

export type { WasmSources };

export const SYNC_SERVER = "wss://staging.subduction.sync.inkandswitch.com";

/**
 * Readable by whoever holds it: pushwork's `APPS.patchwork.key`, so a repo
 * pushwork makes public to Patchwork opens here. Alphaville's `PUBLIC_READ_KEY`.
 */
export const PUBLIC_READ_KEY = "S0hVAHAaug0b+qZGHrc5u3QK77QIdk9KAnD6uqgj6moQAjeQkYNJnerC+2fUcaJYZsn1RnjF2tOYdzRpZxfmhy3loKkBew4PtA9rfBcslNsnSi7IR3Ix9Sbu3Wzd9zScUiAGaX0Bmtb8NOrnkeuRPgBgRZ5pl+W+/VnrXRtmf8gPTa167yRtt51+3ml1oN9JXA/0uCZcE2JEuR1jjY8uun07i1H8RARLSEQAYOHfb9qDHgopOf2Xzb6MQ5rtnYpHRxGUWVQ1qprVhY5Cew4PtA9rfBcslNsnSi7IR3Ix9Sbu3Wzd9zScUiAGaX1wGroNG/qmRh63Obt0Cu+0CHZPSgJw+rqoI+pqEAI3kFIA1p+qwd7LuijXcOocQPiEAdf7uKb4UmtAOmjm2KPU+YuizmDvJy8RswgeWPxT0kDDhpWQwmhmoVN5lSfIjWAzAUtIRAB7Dg+0D2t8FyyU2ydKLshHcjH1Ju7dbN33NJxSIAZpfUJDbVv3vz/rs1sygeLkfI20gHbfKLI1lkOfOijwaW6E3XAaug0b+qZGHrc5u3QK77QIdk9KAnD6uqgj6moQAjeQTAD0JQ6LLRzz2jqxMia1iH+qcwEpEEjJXlqHz1dGNF0xG8VB0ULcd7J4ns2ZUmOv3kcDjBlYxceLJlWLIEwu/1YHS0hEAHAaug0b+qZGHrc5u3QK77QIdk9KAnD6uqgj6moQAjeQQmDh32/agx4KKTn9l82+jEOa7Z2KR0cRlFlUNaqa1YWOcBq6DRv6pkYetzm7dArvtAh2T0oCcPq6qCPqahACN5BBAGfr6s6zmdqeYic6ou0VelGL3tim3QOGG9eYHCkOizBLV1oJ59N9auAkw+tBX8lg5Vc4Z+t52vzkYnRIbSnBgAZLSFAAew4PtA9rfBcslNsnSi7IR3Ix9Sbu3Wzd9zScUiAGaX0gmtb8NOrnkeuRPgBgRZ5pl+W+/VnrXRtmf8gPTa167yQZ4nBRMoOfaCY3BkGXAXkmgkOsU+k0mYZ2WCpX9nAIzYCbDsG5VN6uQRXx9p8HD1RSsxE/mqWqiwqU17olfGMB";

/** Editable by whoever holds it. Alphaville's `PUBLIC_EDIT_KEY`. */
export const PUBLIC_EDIT_KEY = "S0hVAAQiZTn2lWzDsKjegRP152wxcQinuLvQxVi9D5c4ZlfLBdpHz1zkFt2OZKWSfUMg6iu+LH58B+xLwwmU8ud5DhABLGifvawbdPK/+14IHbxMLvho63aSog9tvEAE8yPLiE0HACeaFD15KInC4aCqUW8XkseY37du/PUzCsQ9NvenLm4H7q74KRAbUy0DqgOPLXDa2LO+9xdAWsPswtyjaWkUQTSsAXX/F97PCTQt2N4BHwFg9ygLvgzidy8QtAnLfsUi1kqqTxGQ0uPY51++miReY8f3B0Y05QfcC/e6FuPLcOCAncRnMKc/IRYDZboHfaAqBI6/E5XpMcs0yBpMFqXBbqDaVeJCuK88KFwsBs4S0qljaZDcaePdf3dG6/l38oFunQJ/40tNehcv4Z0MsCYYuBNL2Aa6pokg+z78NGj0hCFUWCR86mp/byPz72iZlEtW1LIVdb8/9MbBwByLiJTdg8QK7pzlhVDDWPixbp4JUVME/nZQVgNfMPdgpR15XnsH6vYR4eZv0vvsDZ2Qx3LuMVXSjRWX54hJMK4cMCguZX/GmcLavJfkwjcTRyUZu5U3RSfxGK3BfpbO7hyUjgaXJjsvMqC6/6GTGo47ZSs6vjPM5r0gMcOCCTjvh4EmvzW102lHnQYFsYlgtgKs59K7E8E3LbjxeZ4QimIrlQJURkqWtuOU1CgzO0etqUupOXiVibZfp9MAeH37QW5N6uPN/QNLSFAALGifvawbdPK/+14IHbxMLvho63aSog9tvEAE8yPLiE0g02lHnQYFsYlgtgKs59K7E8E3LbjxeZ4QimIrlQJURkpkXaADJek6AMwoTtKyxbK/vPjEmK3oquvCCHPKbBUnIzh3tIIAozxWdnrFZPDJcAdiHvu4/AO2QqyDCpch8zoMS0hEAAQiZTn2lWzDsKjegRP152wxcQinuLvQxVi9D5c4ZlfLQuO2qzhkZK94L/UEG3n2QXjSpFbyvFway9duk79ugAeGBCJlOfaVbMOwqN6BE/XnbDFxCKe4u9DFWL0PlzhmV8tBAM0gPYVKy2i7yIO1vXZDhWWr5QNzH93U+kSigckiZxKd5hw52hbv73usbntVKNF2VEt5ngYXiOUhcZizepVPNAtLSEQA47arOGRkr3gv9QQbefZBeNKkVvK8XBrL126Tv26AB4ZCLGifvawbdPK/+14IHbxMLvho63aSog9tvEAE8yPLiE0EImU59pVsw7Co3oET9edsMXEIp7i70MVYvQ+XOGZXy0UAqa6bJK60ci8d0vIOVHV1hjpgmxdvOHRwah6O/9Q13xf3k2EWBHci1GabRD0FUJuVK35HZm+kH45CNm7eAfOGCg==";

export type Identity = "you" | "tray";

export type Node = {
  repo: Repo;
  backend: KeyhiveBackend;
  network: WebSocketNetworkAdapter;
  identity: Identity;
  /** Why it isn't reading as the user, or why a public key didn't import. */
  warnings: string[];
  close(): Promise<void>;
};

function fromBase64(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

function fromBase64Url(base64url: string): Uint8Array {
  const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  return fromBase64(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
}

const hex = (bytes: Uint8Array) =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

type PageHive = { active?: { keyPair?: CryptoKeyPair } };

/**
 * The user's signing key and public key, from the page's keyhive, or why
 * there isn't one.
 */
export async function userKey(
  hive: PageHive | undefined = (globalThis as { hive?: PageHive }).hive,
): Promise<{ secret: Uint8Array; public: Uint8Array } | { missing: string }> {
  const pair = hive?.active?.keyPair;
  if (!pair?.privateKey) return { missing: "the page has no keyhive identity" };
  try {
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    if (!jwk.d || !jwk.x) return { missing: "the page's key has no private part" };
    return { secret: fromBase64Url(jwk.d), public: fromBase64Url(jwk.x) };
  } catch (error) {
    return { missing: `the page's key can't be exported: ${error}` };
  }
}

/**
 * Import the public keys, and send their Anyone groups' ops to every peer
 * (alphaville's `openPublicAccess`). Returns what didn't import.
 */
async function openPublicAccess(backend: KeyhiveBackend): Promise<string[]> {
  const local = backend.keyhive();
  const failed: string[] = [];
  const anyones: Uint8Array[] = [];
  await local.queue.run(async () => {
    for (const [level, text] of [
      ["read", PUBLIC_READ_KEY],
      ["edit", PUBLIC_EDIT_KEY],
    ] as const) {
      let key: PublishedKey | undefined;
      try {
        key = PublishedKey.fromBytes(fromBase64(text));
        await local.keyhive().importPublishedKey(key);
        const anyone = key.resource;
        anyones.push(anyone.toBytes());
        anyone.free();
      } catch (error) {
        failed.push(`couldn't import the public ${level} key: ${error}`);
      } finally {
        key?.free();
      }
    }
  });
  sendAnyoneEvents(local, anyones);
  return failed;
}

/**
 * Add the Anyone groups' events to what keyhive sends each peer. Subduction
 * holds `local.access()`, one object whose methods it looks up on every call,
 * so this changes it in place.
 */
function sendAnyoneEvents(
  local: ReturnType<KeyhiveBackend["keyhive"]>,
  anyones: Uint8Array[],
) {
  if (anyones.length === 0) return;
  const access = local.access();
  const eventsFor = access.eventsForAgent.bind(access);
  access.eventsForAgent = async (id) => {
    const events = await eventsFor(id);
    const seen = new Set([...events.keys()].map(hex));
    for (const anyone of anyones) {
      for (const [hash, event] of await eventsFor(anyone)) {
        if (seen.has(hex(hash))) continue;
        seen.add(hex(hash));
        events.set(hash, event);
      }
    }
    return events;
  };
}

export async function startNode(options: {
  server?: string;
  hive?: PageHive;
  /** Where to keep documents and keyhive state; IndexedDB by default. */
  storage?: (database: string) => StorageAdapter;
  /** Where the wasm is; next to the bundled chunk by default. */
  wasm?: WasmSources;
  log?: (...args: unknown[]) => void;
} = {}): Promise<Node> {
  const log = options.log ?? (() => {});
  await initWasm(options.wasm, log);

  const warnings: string[] = [];
  const key = await userKey(options.hive);
  const identity: Identity = "secret" in key ? "you" : "tray";
  if ("missing" in key) warnings.push(`signing as the tray: ${key.missing}`);

  // A KeyhiveBackend refuses a signing key that isn't the one its storage was
  // made with, so each identity gets a database of its own.
  const database = "secret" in key
    ? `pop-repo3-${hex(key.public.subarray(0, 8))}`
    : "pop-repo3-tray";
  const network = new WebSocketNetworkAdapter(options.server ?? SYNC_SERVER);
  const backend = await KeyhiveBackend.load({
    storage: options.storage?.(database) ?? new IndexedDBStorageAdapter({ database }),
    network: [network],
    ...("secret" in key ? { signingKey: key.secret } : {}),
  });

  warnings.push(...(await openPublicAccess(backend)));
  backend.syncKeyhive();
  network.subscribe((status) => {
    log("pop: repo 3 network", status);
    if (status === "connected") backend.syncKeyhive();
  });

  const repo = new Repo({ backend });
  log("pop: repo 3 ready as", identity, database);
  return {
    repo,
    backend,
    network,
    identity,
    warnings,
    close: () => backend.close(),
  };
}
