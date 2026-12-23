// Print the pre-rendered logo (assets/logo.ansi) plus the version line, only when it fits and the terminal can show it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getVersion } from "../version";

const ASSETS = join(import.meta.dir, "..", "..", "assets");
export const LOGO_WIDTH = 40;
export const LOGO_ROWS = 20;

export interface LogoEnv {
  isTTY: boolean;
  columns: number;
  rows: number;
  noColor: boolean;
}

/** The text to print at startup, or null to print nothing. NO_COLOR, no TTY or a small window all mean nothing. */
export function logoText(env: LogoEnv, version = getVersion()): string | null {
  if (!env.isTTY || env.noColor) return null;
  if (env.columns < LOGO_WIDTH + 2 || env.rows < LOGO_ROWS + 8) return null;
  const art = readFileSync(join(ASSETS, "logo.ansi"), "utf8").trimEnd();
  return `${art}\nkmalu ${version}\n`;
}

export function stdoutLogoEnv(): LogoEnv {
  return {
    isTTY: !!process.stdout.isTTY,
    columns: process.stdout.columns ?? 0,
    rows: process.stdout.rows ?? 0,
    noColor: !!process.env.NO_COLOR,
  };
}
