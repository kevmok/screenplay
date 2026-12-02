#!/usr/bin/env node
// Checks a brand against the edit starter that reads it.
//
// Usage, from the videos workspace:
//   node _shared/edit/check-brand.mjs [<brand folder or edit folder>]
//   e.g. node _shared/edit/check-brand.mjs                              the workspace's brand
//        node _shared/edit/check-brand.mjs quick-tips/install-the-cli/edit   one video's own copy
//
// With no folder, it checks the workspace's brand: config brandFolder, else brand/. A brand folder is
// checked against the starter new edits copy (config editStarter, else _shared/edit/starter/). An edit
// folder is checked against its own styles.
//
// It reports two things, and changes nothing:
//   missing   a role the styles read, as var(--name), that the brand's tokens.css doesn't define.
//             That role has no value in the render.
//   contrast  text that is hard to read at a glance: under 4.5:1 for --ink on --paper, on --accent, and
//             on --badge, for --chip-fg on --chip-bg, and for --endcard-fg on --endcard-bg. A pair whose
//             colors aren't hex or rgb() is listed as not checked.
// The highlight, --marker, sits over the recorded app's own text, so only a frame of the render can
// check it.
//
// Exit codes: 0 nothing found, 1 something found, 2 a usage error.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_FILE, WORKSPACE, setting } from "../config.mjs";

const MIN_CONTRAST = 4.5;
// Text role, then the background it sits on, then what the pair is.
const PAIRS = [
  ["--ink", "--paper", "caption and callout text"],
  ["--ink", "--accent", "a strong caption and the callout numbers"],
  ["--ink", "--badge", 'the "Sped up" badge'],
  ["--chip-fg", "--chip-bg", "the app chip"],
  ["--endcard-fg", "--endcard-bg", "the end card"],
];

const isDir = (path) => existsSync(path) && statSync(path).isDirectory();
const shown = (path) => {
  const near = relative(process.cwd(), path) || ".";
  return near.startsWith("..") && near.length > path.length ? path : near;
};
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

// Every --name: value; in the file, with var(--other) followed to its value.
function readTokens(file) {
  const raw = new Map();
  for (const match of stripComments(readFileSync(file, "utf8")).matchAll(
    /(--[a-z0-9-]+)\s*:\s*([^;{}]+);/gi,
  ))
    raw.set(match[1], match[2].trim());
  const resolveValue = (value, depth = 0) => {
    const ref = value.match(/^var\(\s*(--[a-z0-9-]+)\s*(?:,\s*(.+))?\)$/i);
    if (!ref || depth > 10) return value;
    if (raw.has(ref[1])) return resolveValue(raw.get(ref[1]), depth + 1);
    return ref[2] ? resolveValue(ref[2].trim(), depth + 1) : value;
  };
  return new Map([...raw].map(([name, value]) => [name, resolveValue(value)]));
}

// [r, g, b] in 0 to 255, or null when the value isn't a hex color or rgb().
function parseColor(value) {
  const hex = value.match(/^#([0-9a-f]{3,8})$/i)?.[1];
  if (hex && (hex.length === 3 || hex.length === 4))
    return Array.from(hex.slice(0, 3), (c) => parseInt(c + c, 16));
  if (hex && (hex.length === 6 || hex.length === 8))
    return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const rgb = value.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  return rgb ? rgb.slice(1, 4).map(Number) : null;
}

const luminance = (rgb) => {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// Every role the starter's styles read: var(--name) in styles.css, index.html, and compositions/.
function rolesRead(starter) {
  const files = ["styles.css", "index.html"].map((name) => join(starter, name)).filter(existsSync);
  const compositions = join(starter, "compositions");
  if (isDir(compositions))
    for (const name of readdirSync(compositions))
      if (name.endsWith(".html")) files.push(join(compositions, name));
  const roles = new Set();
  for (const file of files)
    for (const match of stripComments(readFileSync(file, "utf8")).matchAll(
      /var\(\s*(--[a-z0-9-]+)/gi,
    ))
      roles.add(match[1]);
  return [...roles].sort();
}

/**
 * Checks the brand in `brand` against the styles in `starter`.
 * @returns {{ missing: string[], low: { text: string, on: string, what: string, ratio: number }[], unchecked: { text: string, on: string, what: string }[] }}
 */
export function checkBrand(brand, starter) {
  const tokens = readTokens(join(brand, "tokens.css"));
  const missing = rolesRead(starter).filter((role) => !tokens.has(role));
  const low = [];
  const unchecked = [];
  for (const [text, on, what] of PAIRS) {
    if (!tokens.has(text) || !tokens.has(on)) continue;
    const [a, b] = [parseColor(tokens.get(text)), parseColor(tokens.get(on))];
    if (!a || !b) unchecked.push({ text, on, what });
    else {
      const ratio = contrast(a, b);
      if (ratio < MIN_CONTRAST) low.push({ text, on, what, ratio });
    }
  }
  return { missing, low, unchecked };
}

/** The findings as lines to print. An empty list means nothing was found. */
export function brandFindings({ missing, low, unchecked }) {
  const lines = [];
  for (const role of missing)
    lines.push(
      `missing   ${role}: the styles read it and tokens.css doesn't define it, so it has no value in the render.`,
    );
  for (const pair of low)
    lines.push(
      `contrast  ${pair.text} on ${pair.on} is ${pair.ratio.toFixed(2)}:1, under ${MIN_CONTRAST}:1: ${pair.what} will be hard to read at a glance.`,
    );
  for (const pair of unchecked)
    lines.push(
      `unchecked ${pair.text} on ${pair.on} (${pair.what}): one of them isn't a hex color or rgb(), so check it on a frame.`,
    );
  return lines;
}

function configured(key) {
  if (!existsSync(CONFIG_FILE)) return null;
  const value = setting(key, null);
  return typeof value === "string" && value
    ? resolve(WORKSPACE, value.replace(/^~(?=$|\/)/, homedir()))
    : null;
}

function main(argv) {
  const fail = (message) => {
    console.error(`check-brand: ${message}`);
    process.exit(2);
  };
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: node _shared/edit/check-brand.mjs [<brand folder or edit folder>]");
    process.exit(0);
  }
  if (argv.length > 1) fail("name one folder, or none for the workspace's brand.");
  let brand;
  let starter;
  try {
    const given = argv[0]
      ? resolve(argv[0])
      : (configured("brandFolder") ?? join(WORKSPACE, "brand"));
    if (!isDir(given) && !argv[0]) {
      console.log(
        `The workspace has no brand folder at ${shown(given)}/, so new edits use the starter's own brand. Nothing to check.`,
      );
      process.exit(0);
    }
    if (!isDir(given)) fail(`${shown(given)} isn't a folder.`);
    const isEdit = existsSync(join(given, "index.html")) && isDir(join(given, "brand"));
    brand = isEdit ? join(given, "brand") : given;
    starter = isEdit
      ? given
      : (configured("editStarter") ?? fileURLToPath(new URL("starter", import.meta.url)));
  } catch (error) {
    fail(error.message);
  }
  if (!existsSync(join(brand, "tokens.css")))
    fail(`${shown(brand)} has no tokens.css, so it isn't a brand folder.`);
  if (!existsSync(join(starter, "styles.css")))
    fail(`${shown(starter)} has no styles.css to check the brand against.`);
  const lines = brandFindings(checkBrand(brand, starter));
  console.log(`Brand ${shown(brand)}/, against the styles in ${shown(starter)}/:`);
  if (!lines.length)
    console.log(
      "  Every role is defined, and every text pair reads at 4.5:1 or better. Check the highlight on a frame.",
    );
  for (const line of lines) console.log(`  ${line}`);
  process.exit(lines.length ? 1 : 0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2));
