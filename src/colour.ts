/**
 * Colour, when there is somewhere to put it. Honours NO_COLOR and FORCE_COLOR,
 * and a pipe gets plain text, so `pop cat pack | tee` stays readable.
 */

import process from "node:process";

export function supportsColour(): boolean {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return true;
  return process.stdout.isTTY === true;
}

const on = supportsColour();

const wrap =
  (code: string) =>
  (text: string | number): string =>
    on ? `\x1b[${code}m${text}\x1b[0m` : String(text);

export const bold = wrap("1");
export const dim = wrap("2");
export const red = wrap("31");
export const green = wrap("32");
export const yellow = wrap("33");
export const blue = wrap("34");
export const cyan = wrap("36");
