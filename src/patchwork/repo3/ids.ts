/**
 * Telling automerge-repo 3 documents from automerge-repo 2 ones by their url
 * alone, before any repo is loaded.
 *
 * A repo 2 id is 16 bytes. A repo 3 document minted by keyhive is 32 (it is
 * the keyhive document's verifying key), so its url is about twice as long.
 * Repo 3 also reads 16-byte ids, zero-padded to 32, so the padding is what
 * gives an old id away once parsed: this looks at the bytes as written.
 */

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const DIGIT = new Map([...ALPHABET].map((char, i) => [char, i]));

/** bs58 decoded to bytes, or undefined if `text` isn't base58. */
function base58(text: string): Uint8Array | undefined {
  const bytes: number[] = [];
  for (const char of text) {
    let carry = DIGIT.get(char);
    if (carry === undefined) return undefined;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const char of text) {
    if (char !== "1") break;
    bytes.push(0);
  }
  return new Uint8Array(bytes.reverse());
}

const CHECKSUM = 4;
const LONG = 32;

/** The id part of an `automerge:` url (no heads, no path), or undefined. */
export function idOf(url: string): string | undefined {
  if (!url.startsWith("automerge:")) return undefined;
  return url.slice("automerge:".length).split(/[#/]/)[0] || undefined;
}

/**
 * Whether `url` is an `automerge:` url naming a 32-byte (automerge-repo 3)
 * document. Heads and a path after it are allowed. The bs58check checksum
 * isn't verified: a bad one fails later, when a repo parses it.
 */
export function isLongAutomergeUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  const id = idOf(url);
  if (!id) return false;
  const bytes = base58(id);
  if (bytes?.length !== LONG + CHECKSUM) return false;
  return bytes.subarray(16, LONG).some((byte) => byte !== 0);
}
