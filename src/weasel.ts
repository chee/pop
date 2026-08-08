import { supportsColour } from "./colour.ts";
// Mustela erminea in winter coat, from a photograph: long tubular body with an
// arched back, small head turned to face you, short legs, and a tail whose
// outer third is a thick black brush.
//
//   W white fur   K black tail tip   e eye   n nose   . nothing
const SPRITE = [
  ".............................................WW...WW.....",
  "............................................WWWWWWWWWW...",
  "...........................................WWeWWWWWeWW...",
  "...........................................WWWWWnWWWWW...",
  "............................................WWWWWWWWWWW..",
  ".............................................WWWWWWWWW...",
  "..................................WWWWWWWWWWWWWWWWWW.....",
  "..........................WWWWWWWWWWWWWWWWWWWWWWWWW......",
  "....................WWWWWWWWWWWWWWWWWWWWWWWWWWWWW........",
  "...............WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW..........",
  "............WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW............",
  "...........WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW..............",
  "....KKKKWWWWWWWWWWWWW.......WWWW.......WWWW..............",
  ".KKKKKKKKKK.................WWWW.......WWWW..............",
  "KKKKKKKKK...................WWWW.......WWWW..............",
  ".KKKKKK......................WW.........WW...............",
];

// Truecolour, not palette indices: a theme is free to decide that "white" is
// beige and "magenta" is orange, and then the ermine isn't an ermine.
const rgb = (r: number, g: number, b: number) => `\x1b[38;2;${r};${g};${b}m`;

const C = {
  fur: rgb(255, 255, 255),
  dark: rgb(24, 22, 24),
  eye: rgb(12, 10, 12),
  nose: rgb(244, 158, 178),
  off: "\x1b[0m",
};

const BLOCK = "█";

// Without colour a dark block is indistinguishable from a white one, so the
// eye and nose become holes in the fur instead.
const INK: Record<string, { code: string; mono: string }> = {
  W: { code: C.fur, mono: BLOCK },
  K: { code: C.dark, mono: BLOCK },
  e: { code: C.eye, mono: " " },
  n: { code: C.nose, mono: " " },
};

function draw(colour: boolean): string {
  return SPRITE.map((row) => {
    let out = "";
    let current = "";
    for (const cell of row) {
      const ink = INK[cell];
      if (!ink) {
        if (colour && current) {
          out += C.off;
          current = "";
        }
        out += " ";
        continue;
      }
      if (!colour) {
        out += ink.mono;
        continue;
      }
      if (ink.code !== current) {
        out += ink.code;
        current = ink.code;
      }
      out += BLOCK;
    }
    return (colour && current ? out + C.off : out).replace(/\s+$/, "");
  }).join("\n");
}

export function weasel(colour = supportsColour()): string {
  return ["", draw(colour), ""].join("\n");
}
