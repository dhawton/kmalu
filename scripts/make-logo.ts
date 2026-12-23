// Pre-render assets/logo.svg into assets/logo.ansi (24-bit colour, half-block) and assets/logo.txt (plain).
// Dev only: `bun scripts/make-logo.ts`. The runtime reads the two text files and needs no rasterizer.
import { Resvg } from "@resvg/resvg-js";
import { readFileSync, writeFileSync } from "node:fs";

const ROWS = 20; // text rows; each row is 2 pixel rows
const COLS = 40; // pixels wide; keeps a roughly square logo (a cell is about 1:2)
const svg = readFileSync("assets/logo.svg", "utf8");
const img = new Resvg(svg, { fitTo: { mode: "width", value: COLS } }).render();
const { width: W, height: H, pixels } = { width: img.width, height: img.height, pixels: img.pixels };
// Resize height to 2*ROWS by padding/cropping to the right aspect: the logo is square, so H == W == COLS (40 = 2*20).
const px = (x: number, y: number): [number, number, number, number] => {
  if (x >= W || y >= H) return [0, 0, 0, 0];
  const i = (y * W + x) * 4;
  return [pixels[i]!, pixels[i + 1]!, pixels[i + 2]!, pixels[i + 3]!];
};
const solid = (p: number[]) => p[3]! > 96;
const ansi: string[] = [];
const plain: string[] = [];
for (let r = 0; r < ROWS; r++) {
  let a = "";
  let t = "";
  for (let x = 0; x < W; x++) {
    const top = px(x, 2 * r);
    const bot = px(x, 2 * r + 1);
    const ts = solid(top);
    const bs = solid(bot);
    if (!ts && !bs) {
      a += " ";
      t += " ";
    } else if (ts && bs) {
      a += `\x1b[38;2;${top[0]};${top[1]};${top[2]}m\x1b[48;2;${bot[0]};${bot[1]};${bot[2]}m▀\x1b[0m`;
      t += "█";
    } else if (ts) {
      a += `\x1b[38;2;${top[0]};${top[1]};${top[2]}m\x1b[49m▀\x1b[0m`;
      t += "▀";
    } else {
      a += `\x1b[38;2;${bot[0]};${bot[1]};${bot[2]}m\x1b[49m▄\x1b[0m`;
      t += "▄";
    }
  }
  ansi.push(a.replace(/\s+$/, ""));
  plain.push(t.replace(/\s+$/, ""));
}
writeFileSync("assets/logo.ansi", `${ansi.join("\n")}\n`);
writeFileSync("assets/logo.txt", `${plain.join("\n")}\n`);
console.log(`wrote assets/logo.ansi and assets/logo.txt (${W}x${H} px, ${ROWS} rows)`);
