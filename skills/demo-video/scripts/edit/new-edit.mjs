#!/usr/bin/env node
// Starts a video's edit: copies the edit starter into <video>/edit/ and sets its title.
//
// Usage, from the videos workspace:
//   node _shared/edit/new-edit.mjs <video folder> [--title "<title>"]
//   e.g. node _shared/edit/new-edit.mjs quick-tips/install-the-cli
//
// The starter is _shared/edit/starter/, which setup copies from the demo-video skill's templates/edit/.
// When config.local.json sets editStarter, a folder relative to the workspace or absolute, it copies
// that folder instead. It copies everything but .DS_Store, generated media, and caches (assets/footage/,
// assets/audio/, renders/, snapshots/, .thumbnails/, .transcode-cache/), so a finished edit can serve as
// a starter. The starter needs an index.html.
//
// The brand comes next: the workspace's brand folder, copied over the new edit's brand/. That folder is
// config brandFolder, relative to the workspace or absolute, or else <workspace>/brand/ when it exists.
// It needs a tokens.css. With no brand folder, the edit keeps the starter's own brand/. Then it checks
// the edit's brand with check-brand.mjs, beside this file, and prints what it finds: a role the styles
// read that tokens.css lacks, or text that is hard to read. A finding doesn't stop the scaffold.
//
// The title goes into index.html's <title>: --title, else the heading of the video's dashboard
// (<video>/README.md) once it's filled in, else the slug in words. The starter README's "# Edit" heading
// gets the slug, as "# Edit: install the cli".
// It refuses to run when <video>/edit/ exists, and changes nothing else.
import { cpSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_FILE, WORKSPACE, setting } from "../config.mjs";
import { brandFindings, checkBrand } from "./check-brand.mjs";

const USAGE = 'Usage: node _shared/edit/new-edit.mjs <video folder> [--title "<title>"]';
const DEFAULT_STARTER = fileURLToPath(new URL("starter", import.meta.url));
const SKIP = [
  "assets/footage",
  "assets/audio",
  "renders",
  "snapshots",
  ".thumbnails",
  ".transcode-cache",
];
const TEMPLATE_HEADING = "Series: Video title";

const fail = (message) => {
  console.error(`new-edit: ${message}`);
  process.exit(1);
};
const shown = (path) => {
  const near = relative(process.cwd(), path) || ".";
  return near.startsWith("..") && near.length > path.length ? path : near;
};
const isDir = (path) => existsSync(path) && statSync(path).isDirectory();
const words = (slug) =>
  slug
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
const escapeHtml = (text) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function parseArgs(argv) {
  let video;
  let title;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else if (arg === "--title") title = argv[++i];
    else if (arg.startsWith("--title=")) title = arg.slice("--title=".length);
    else if (arg.startsWith("-")) fail(`unknown option ${arg}.\n${USAGE}`);
    else if (video === undefined) video = arg;
    else fail(`unexpected argument ${arg}.\n${USAGE}`);
  }
  if (!video) fail(`name the video folder.\n${USAGE}`);
  if (title !== undefined && !title.trim()) fail(`--title needs a title.\n${USAGE}`);
  return { video: resolve(video), title: title?.trim() };
}

function starterFolder() {
  let custom = null;
  if (existsSync(CONFIG_FILE)) {
    try {
      custom = setting("editStarter", null);
    } catch (error) {
      fail(error.message);
    }
  }
  if (custom !== null && typeof custom !== "string")
    fail(`editStarter in ${shown(CONFIG_FILE)} must be a folder path.`);
  if (!custom) {
    if (!isDir(DEFAULT_STARTER)) {
      fail(
        `no edit starter at ${shown(DEFAULT_STARTER)}. Setup copies it from the demo-video skill's templates/edit/; run setup again, or copy that folder there.`,
      );
    }
    return DEFAULT_STARTER;
  }
  const folder = resolve(WORKSPACE, custom.replace(/^~(?=$|\/)/, homedir()));
  if (!isDir(folder))
    fail(`editStarter in ${shown(CONFIG_FILE)} is "${custom}", and ${folder} isn't a folder.`);
  return folder;
}

function brandFolder() {
  let custom = null;
  if (existsSync(CONFIG_FILE)) {
    try {
      custom = setting("brandFolder", null);
    } catch (error) {
      fail(error.message);
    }
  }
  if (custom !== null && typeof custom !== "string")
    fail(`brandFolder in ${shown(CONFIG_FILE)} must be a folder path.`);
  const folder = custom
    ? resolve(WORKSPACE, custom.replace(/^~(?=$|\/)/, homedir()))
    : join(WORKSPACE, "brand");
  if (!isDir(folder)) {
    if (custom)
      fail(`brandFolder in ${shown(CONFIG_FILE)} is "${custom}", and ${folder} isn't a folder.`);
    return null;
  }
  if (!existsSync(join(folder, "tokens.css")))
    fail(
      `${shown(folder)} has no tokens.css, so it isn't a brand folder. Copy _shared/edit/starter/brand/ there and change its values.`,
    );
  return folder;
}

function titleFor(video, given) {
  if (given) return given;
  const dashboard = join(video, "README.md");
  if (existsSync(dashboard)) {
    const heading = readFileSync(dashboard, "utf8")
      .match(/^# (.+)$/m)?.[1]
      .trim();
    if (heading && heading !== TEMPLATE_HEADING) return heading;
  }
  return words(basename(video));
}

const { video, title: givenTitle } = parseArgs(process.argv.slice(2));
if (!isDir(video)) fail(`${shown(video)} isn't a folder. Start the video from _template/ first.`);
const target = join(video, "edit");
if (existsSync(target)) fail(`${shown(target)} already exists. Nothing was changed.`);

const starter = starterFolder();
if (!existsSync(join(starter, "index.html")))
  fail(`${shown(starter)} has no index.html, so it isn't a Hyperframes project.`);
const brand = brandFolder();

cpSync(starter, target, {
  recursive: true,
  filter: (source) => {
    const inside = relative(starter, source).split(sep).join("/");
    return (
      basename(source) !== ".DS_Store" &&
      !SKIP.some((skip) => inside === skip || inside.startsWith(`${skip}/`))
    );
  },
});
if (brand)
  cpSync(brand, join(target, "brand"), {
    recursive: true,
    filter: (source) => basename(source) !== ".DS_Store",
  });

const title = titleFor(video, givenTitle);
const index = join(target, "index.html");
const html = readFileSync(index, "utf8");
const TITLE = /<title>[^<]*<\/title>/;
if (TITLE.test(html))
  writeFileSync(
    index,
    html.replace(TITLE, () => `<title>${escapeHtml(title)}</title>`),
  );
else console.warn(`new-edit: ${shown(index)} has no <title>, so the title wasn't set.`);
const readme = join(target, "README.md");
if (existsSync(readme)) {
  const text = readFileSync(readme, "utf8");
  if (text.startsWith("# Edit\n"))
    writeFileSync(
      readme,
      `# Edit: ${basename(video).replace(/-/g, " ")}\n${text.slice("# Edit\n".length)}`,
    );
}

console.log(`Copied ${shown(starter)}/ to ${shown(target)}/, titled "${title}".`);
console.log(
  brand
    ? `Brand: copied ${shown(brand)}/ over ${shown(join(target, "brand"))}/.`
    : `Brand: the starter's own. To use yours, put a brand folder at ${shown(join(WORKSPACE, "brand"))}/, by the edit reference's "The brand".`,
);
if (existsSync(join(target, "brand/tokens.css")) && existsSync(join(target, "styles.css"))) {
  const findings = brandFindings(checkBrand(join(target, "brand"), target));
  if (findings.length)
    console.warn(
      `Brand check, by _shared/edit/check-brand.mjs:\n${findings.map((line) => `  ${line}`).join("\n")}`,
    );
}
if (relative(WORKSPACE, resolve(video, "../..")) !== "") {
  console.warn(
    `new-edit: ${shown(video)} isn't at <videos workspace>/<series>/<slug>/, so the scripts in edit/scripts/ won't find _shared/. Run the shared tools directly.`,
  );
}
console.log(
  `Next: the edit reference's steps, then lint from the edit folder: npx --yes hyperframes lint .`,
);
