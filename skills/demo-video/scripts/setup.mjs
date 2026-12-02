#!/usr/bin/env node
// Sets up a videos workspace from the demo-video skill, or checks and updates one.
//
// Usage, from anywhere. It runs from the skill folder and needs only Node, no packages:
//   node <skill>/scripts/setup.mjs <workspace> [--add-on <folder>]... [--apply] [--force] [--only <path>]...
//   node <skill>/scripts/setup.mjs [<workspace>] --machine
//
// Every run first checks that the screenplay skills this one links to, screenplay,
// screenplay-scenarios, and screenplay-look, are installed beside it, and prints the command that
// installs the missing ones.
//
// --machine checks whether this machine can make a video in <workspace>, videos by default, and
// changes nothing: the screenplay skills, the tools (Xcode's command line tools, Python 3, swiftc,
// Homebrew when a tool is missing, Node, npm, ffmpeg and ffprobe, uv), then the workspace's machine
// state (the toolkit, screenplay, Chromium, config.local.json, Chrome and the saved sign-in when the
// config has sites, the taste file, and the voice guide). It ends with the fixes, in order, and
// exits 1 when there is one.
//
// First run, when <workspace>/_shared/.toolkit.json doesn't exist yet:
//   Creates the workspace from the skill's templates/workspace/ (its gitignore becomes .gitignore),
//   copies the toolkit into _shared/, creates _shared/auth/local/, writes _shared/.toolkit.json, and
//   prints the next steps. It creates only files that don't exist yet, and lists each existing file
//   it kept.
//
// Later runs report how the workspace differs from this skill, and change nothing:
//   Toolkit: each file's state, with a diff for every difference.
//   Template: template files missing from the workspace, and the ones that differ from the skill's
//   template. Setup never changes an existing template file; merge what you want by hand.
//   --apply     copy updated and new toolkit files, create missing template files, and update the manifest
//   --force     with --apply, also replace toolkit files changed or deleted in the workspace
//   --only P    with --apply, act only on workspace paths under P, such as _shared/edit/. Repeatable.
//
// The toolkit is every file in the skill's scripts/, copied to _shared/<path>, except this file, which
// always runs from the skill; plus templates/edit/, copied to _shared/edit/starter/<path>. .DS_Store,
// .cache/, __pycache__/, and node_modules/ are skipped.
//
// An add-on is a folder that adds one product's or one team's files to a workspace. --add-on <folder>
// treats it like a second skill, on a first run or a later one. Repeatable.
//   <folder>/VERSION               required: the version stamped on its files
//   <folder>/scripts/              joins the toolkit: copied to _shared/<path>, and tracked like the skill's
//   <folder>/templates/workspace/  joins the template: copied to the workspace where a file is missing
// Its name is its folder's name. A later run checks an add-on's files only when --add-on names it again,
// since the manifest records the add-on's name and never a path on one machine.
//
// Manifest: { skill, version, addOns: { "<name>": "<version>" }, files: { "<path under _shared/>":
// { version, sha256, addOn } } }, where sha256 is the file as copied, so a different hash in the
// workspace means a local edit, and addOn is set on an add-on's file. Files in _shared/ that the
// manifest doesn't list are the workspace's own.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const SKILL = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
// The screenplay skills, which this skill's references link to as ../<name>/SKILL.md. The skills CLI
// installs each skill of a repo as its own folder, so they sit beside this one.
const SCREENPLAY_SKILLS = ["screenplay", "screenplay-scenarios", "screenplay-look"];
const SELF = "setup.mjs";
const SOURCES = [
  { from: "scripts", to: "", skip: (rel) => rel === SELF },
  { from: "templates/edit", to: "edit/starter/" },
];
const TEMPLATE = join(SKILL, "templates/workspace");
// The template names the Node a workspace needs, and no screenplay: the install step adds the newest,
// and the workspace's own package.json and lockfile keep what it installed. The skill describes the
// newest screenplay, so the machine check compares a workspace's with npm's latest.
const TEMPLATE_PACKAGE = JSON.parse(readFileSync(join(TEMPLATE, "package.json"), "utf8"));
const INSTALL_SCREENPLAY = "npm install --save-dev screenplay-video@latest";
const NODE_MIN = TEMPLATE_PACKAGE.engines.node.replace(/^[\^~>=\s]+/, "");
// Whether version a is b or later, by major, minor and patch. A prerelease counts as its release.
const atLeast = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(/[.-]/).slice(0, 3).map(Number));
  const i = x.findIndex((n, k) => n !== y[k]);
  return i === -1 || x[i] > y[i];
};
const RENAMES = { gitignore: ".gitignore" };
// Template files the user makes their own at once. Later runs only create them when missing.
const STARTERS = new Set(["AGENTS.md", "README.md", "ideas.md"]);
const SKIP_DIRS = new Set([
  ".cache",
  "__pycache__",
  "node_modules",
  ".thumbnails",
  ".transcode-cache",
]);
const DIFF_LINES = 200;
const README =
  "Which version each toolkit file in this folder came from. Setup writes it when it copies the demo-video skill's scripts/<path> to _shared/<path>, its templates/edit/<path> to _shared/edit/starter/<path>, and an add-on's scripts/<path> to _shared/<path>, and reads it to report updates. A file with addOn came from that add-on, and addOns lists each add-on's version. sha256 is the file as copied, so a different hash here means a local edit. Files not listed are this workspace's own, and setup leaves them alone.";

const USAGE =
  "Usage: node <skill>/scripts/setup.mjs <workspace> [--add-on <folder>]... [--apply] [--force] [--only <path>]...\n       node <skill>/scripts/setup.mjs [<workspace>] --machine";
const fail = (message, code = 1) => {
  console.error(`setup: ${message}`);
  process.exit(code);
};

function parseArgs(argv) {
  const options = { apply: false, force: false, machine: false, only: [], addOns: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      console.log(
        "First run creates the workspace. Later runs report differences and change nothing without --apply.",
      );
      console.log(
        "--add-on <folder> adds an add-on's scripts and workspace files, on a first run or a later one.",
      );
      console.log(
        "--machine checks this machine's tools and the workspace's machine state, lists the fixes in order, and changes nothing.",
      );
      process.exit(0);
    } else if (arg === "--apply") options.apply = true;
    else if (arg === "--machine") options.machine = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--only")
      options.only.push(argv[++i] ?? fail(`--only needs a path.\n${USAGE}`, 2));
    else if (arg.startsWith("--only=")) options.only.push(arg.slice("--only=".length));
    else if (arg === "--add-on")
      options.addOns.push(argv[++i] ?? fail(`--add-on needs a folder.\n${USAGE}`, 2));
    else if (arg.startsWith("--add-on=")) options.addOns.push(arg.slice("--add-on=".length));
    else if (arg.startsWith("-")) fail(`unknown option ${arg}.\n${USAGE}`, 2);
    else if (options.workspace === undefined) {
      options.workspaceArg = arg;
      options.workspace = resolve(arg);
    } else fail(`unexpected argument ${arg}.\n${USAGE}`, 2);
  }
  if (options.machine) {
    if (options.apply || options.force || options.only.length || options.addOns.length)
      fail("--machine changes nothing, so it takes no other option.", 2);
    options.workspaceArg ??= "videos";
    options.workspace ??= resolve(options.workspaceArg);
  }
  if (!options.workspace)
    fail(`name the workspace folder, such as videos in your repo.\n${USAGE}`, 2);
  if (options.force && !options.apply) fail("--force works only with --apply.", 2);
  options.only = options.only
    .map((p) => p.replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter(Boolean);
  return options;
}

const posix = (path) => path.split("\\").join("/");
const shown = (path) => {
  const rel = relative(process.cwd(), path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
};
const sha = (file) =>
  existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null;
const readVersion = () => {
  const file = join(SKILL, "VERSION");
  if (!existsSync(file)) fail(`the skill has no VERSION file at ${shown(file)}.`);
  return readFileSync(file, "utf8").trim();
};

// Each --add-on folder as { name, version, root }.
function readAddOns(folders) {
  const addOns = [];
  for (const folder of folders) {
    const root = resolve(folder);
    if (!existsSync(root) || !statSync(root).isDirectory())
      fail(`--add-on ${folder} isn't a folder.`, 2);
    const name = basename(root);
    const versionFile = join(root, "VERSION");
    if (!existsSync(versionFile))
      fail(`the add-on at ${shown(root)} has no VERSION file, so its files can't be stamped.`);
    if (!existsSync(join(root, "scripts")) && !existsSync(join(root, "templates/workspace"))) {
      fail(
        `the add-on at ${shown(root)} has no scripts/ and no templates/workspace/, so there's nothing to add.`,
      );
    }
    if (root === SKILL)
      fail("--add-on names the demo-video skill itself. Name an add-on's folder.", 2);
    if (addOns.some((a) => a.name === name)) fail(`--add-on names ${name} twice.`, 2);
    addOns.push({ name, version: readFileSync(versionFile, "utf8").trim(), root });
  }
  return addOns;
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => posix(relative(dir, join(entry.parentPath ?? entry.path, entry.name))))
    .filter((rel) => {
      const parts = rel.split("/");
      return (
        parts.at(-1) !== ".DS_Store" && !parts.slice(0, -1).some((part) => SKIP_DIRS.has(part))
      );
    })
    .sort();
}

// Every toolkit file, the skill's and each add-on's: its key under _shared/, mapped to its source path,
// the version to stamp, and its add-on's name (undefined for the skill's own).
function toolkitFiles(version, addOns) {
  const files = new Map();
  for (const source of SOURCES) {
    for (const rel of listFiles(join(SKILL, source.from))) {
      if (source.skip?.(rel)) continue;
      files.set(source.to + rel, { from: join(SKILL, source.from, rel), version });
    }
  }
  for (const addOn of addOns) {
    for (const rel of listFiles(join(addOn.root, "scripts"))) {
      const taken = files.get(rel);
      if (taken)
        fail(
          `the add-on ${addOn.name} has scripts/${rel}, and ${taken.addOn ? `the add-on ${taken.addOn}` : "the skill"} already puts a file at _shared/${rel}. Rename one.`,
        );
      files.set(rel, {
        from: join(addOn.root, "scripts", rel),
        version: addOn.version,
        addOn: addOn.name,
      });
    }
  }
  return files;
}

// Every template file, the skill's and each add-on's: its path in the workspace and its source path.
function templateFiles(addOns) {
  const files = new Map(
    listFiles(TEMPLATE).map((rel) => [RENAMES[rel] ?? rel, join(TEMPLATE, rel)]),
  );
  for (const addOn of addOns) {
    const root = join(addOn.root, "templates/workspace");
    for (const rel of listFiles(root)) {
      const to = RENAMES[rel] ?? rel;
      if (files.has(to))
        fail(
          `the add-on ${addOn.name} has templates/workspace/${rel}, and ${to} already comes from the skill or another add-on. An add-on adds files; it never replaces one.`,
        );
      files.set(to, join(root, rel));
    }
  }
  return files;
}

// A source path as the reports name it: "skill scripts/x" or "add-on <name> scripts/x".
function sourceLabel(from, addOns) {
  const addOn = addOns.find((a) => from.startsWith(`${a.root}/`));
  return addOn
    ? `add-on ${addOn.name} ${posix(relative(addOn.root, from))}`
    : `skill ${posix(relative(SKILL, from))}`;
}

function copy(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  chmodSync(to, statSync(from).mode & 0o777);
}

const isBinary = (file) => readFileSync(file).subarray(0, 8000).includes(0);

// Prints a unified diff from `a` to `b`, cut to DIFF_LINES lines.
function printDiff(a, b, labelA, labelB) {
  if (!existsSync(a) || !existsSync(b)) return;
  if (isBinary(a) || isBinary(b)) {
    console.log(`      (binary files differ: ${shown(a)} and ${shown(b)})`);
    return;
  }
  const result = spawnSync("diff", ["-u", "--label", labelA, "--label", labelB, a, b], {
    encoding: "utf8",
  });
  if (result.error) {
    console.log(`      (no diff tool here; compare ${shown(a)} with ${shown(b)})`);
    return;
  }
  const lines = result.stdout.replace(/\n$/, "").split("\n");
  for (const line of lines.slice(0, DIFF_LINES)) console.log(`      ${line}`);
  if (lines.length > DIFF_LINES)
    console.log(`      … ${lines.length - DIFF_LINES} more lines: diff -u ${shown(a)} ${shown(b)}`);
}

// One toolkit file's state, from the skill's hash (S), the manifest's (M), and the workspace's (W).
function toolkitState(S, M, W) {
  if (!S) return "removed";
  if (W === S) return M === S ? "current" : "matches";
  if (!M) return W ? "clash" : "new";
  if (!W) return "deleted";
  if (S !== M && W === M) return "update";
  if (S === M) return "edited";
  return "both";
}

// A manifest entry for a file copied or recorded now.
const stamp = (source, sha256) => ({
  version: source.version,
  sha256,
  ...(source.addOn ? { addOn: source.addOn } : {}),
});

const HINTS = {
  new: "new in the skill or an add-on; --apply copies it",
  update: "changed in the skill or an add-on; --apply copies it",
  matches: "already matches the skill's or the add-on's; --apply records it in the manifest",
  edited:
    "changed here and kept. Send the change to the skill as a pull request, or replace it with --apply --force",
  both: "changed in the skill and here; kept. Merge by hand, or take the skill's with --apply --force",
  clash: "the workspace has its own file here; kept. --apply --force replaces it with the skill's",
  deleted: "deleted here; left deleted. --apply --force restores it",
  removed:
    "no longer in the skill; --apply stops tracking it and leaves the file. If an add-on carries it now, name that add-on with --add-on first",
};

function writeManifest(file, manifest) {
  const ordered = Object.fromEntries(
    Object.entries(manifest.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const addOns = Object.fromEntries(
    Object.entries(manifest.addOns ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const body = {
    _readme: README,
    skill: "demo-video",
    version: manifest.version,
    ...(Object.keys(addOns).length ? { addOns } : {}),
    files: ordered,
  };
  writeFileSync(file, JSON.stringify(body, null, 2) + "\n");
}

function firstRun(ws, version, addOns) {
  if (existsSync(ws) && !statSync(ws).isDirectory()) fail(`${shown(ws)} is a file, not a folder.`);
  mkdirSync(ws, { recursive: true });
  const created = [];
  const kept = [];
  for (const [rel, from] of templateFiles(addOns)) {
    const to = join(ws, rel);
    if (existsSync(to)) kept.push(rel);
    else {
      copy(from, to);
      created.push(rel);
    }
  }
  const files = {};
  let copied = 0;
  let adopted = 0;
  const clashes = [];
  for (const [key, source] of toolkitFiles(version, addOns)) {
    const to = join(ws, "_shared", key);
    const W = sha(to);
    const S = sha(source.from);
    if (!W) {
      copy(source.from, to);
      copied++;
    } else if (W === S) adopted++;
    else {
      clashes.push(`_shared/${key}`);
      continue;
    }
    files[key] = stamp(source, S);
  }
  const local = join(ws, "_shared/auth/local");
  mkdirSync(local, { recursive: true, mode: 0o700 });
  chmodSync(local, 0o700);
  writeManifest(join(ws, "_shared/.toolkit.json"), {
    version,
    addOns: Object.fromEntries(addOns.map((a) => [a.name, a.version])),
    files,
  });

  const withAddOns = addOns.length
    ? `, with the add-on${addOns.length === 1 ? "" : "s"} ${addOns.map((a) => `${a.name} ${a.version}`).join(" and ")}`
    : "";
  console.log(
    `Created the videos workspace at ${shown(ws)} from the demo-video skill ${version}${withAddOns}.`,
  );
  console.log(
    `  Template: ${created.length} files created${kept.length ? `; kept ${kept.length} existing: ${kept.join(", ")}` : ""}.`,
  );
  console.log(
    `  Toolkit: ${copied} files copied into _shared/${adopted ? `, ${adopted} already matching` : ""}; versions in _shared/.toolkit.json.`,
  );
  for (const path of clashes)
    console.log(`  Kept your ${path}, which differs from the skill's. A later run shows the diff.`);
  const refs = shown(join(SKILL, "references"));
  console.log(`
Next steps, from ${shown(ws)}. The numbers are the steps in ${refs}/setup.md, and this run was step 2:
  3. ${INSTALL_SCREENPLAY}, then npx screenplay setup. The first installs the newest screenplay, the npm package screenplay-video, with Playwright, and writes the lockfile. The second downloads Chromium and checks ffmpeg.
  4. Copy config.example.json to config.local.json, and replace every <placeholder>.
  5. The user creates the secrets files that _shared/auth/secrets.md lists, from their own terminal.
  6. npm run signin, by ${refs}/sign-in.md. A workspace that records only public pages skips it.
  7. Write the taste file and voice guide, and set the brand, by ${refs}/personal-files.md.
Then check the machine: node ${shown(join(SKILL, "scripts/setup.mjs"))} ${shown(ws)} --machine
Committing the workspace, lockfile included, is the user's call.`);
  for (const addOn of addOns) {
    const steps = join(addOn.root, "references/setup.md");
    if (existsSync(steps))
      console.log(
        `Right after step 4, before step 5: the add-on ${addOn.name}'s own steps, in ${shown(steps)}`,
      );
  }
}

// Whether a workspace's template file still matches the template. The install step adds
// screenplay-video to package.json, which the template leaves out, so that line alone isn't a
// difference.
function sameTemplateFile(rel, to, from) {
  if (sha(to) === sha(from)) return true;
  if (rel !== "package.json") return false;
  try {
    const [mine, theirs] = [to, from].map((file) => JSON.parse(readFileSync(file, "utf8")));
    delete mine.devDependencies?.["screenplay-video"];
    return isDeepStrictEqual(mine, theirs);
  } catch {
    return false;
  }
}

function check(ws, version, options, addOns) {
  const manifestFile = join(ws, "_shared/.toolkit.json");
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  } catch (error) {
    fail(`${shown(manifestFile)} isn't valid JSON: ${error.message}`);
  }
  manifest.files ??= {};
  const selected = (path) =>
    !options.only.length || options.only.some((p) => path === p || path.startsWith(`${p}/`));

  console.log(`Skill: demo-video ${version}, at ${shown(SKILL)}`);
  console.log(
    `Workspace: ${shown(ws)}, toolkit ${manifest.version ?? "unknown"}${manifest.version === version ? "" : `, skill has ${version}`}`,
  );
  manifest.addOns ??= {};
  for (const addOn of addOns) {
    const had = manifest.addOns[addOn.name];
    console.log(
      `Add-on: ${addOn.name} ${addOn.version}, at ${shown(addOn.root)}${had === addOn.version ? "" : had ? `; the workspace has ${had}` : "; new to this workspace"}`,
    );
  }
  // An add-on the workspace has and this run doesn't name: its files are left alone, never called removed.
  const named = new Set(addOns.map((a) => a.name));
  const unnamed = Object.keys(manifest.addOns).filter((name) => !named.has(name));
  for (const name of unnamed)
    console.log(
      `Add-on: ${name} ${manifest.addOns[name]} isn't checked. Pass --add-on <its folder> to check it.`,
    );

  // Toolkit.
  const skillFiles = toolkitFiles(version, addOns);
  const tracked = Object.keys(manifest.files).filter(
    (key) => !unnamed.includes(manifest.files[key].addOn),
  );
  const keys = [...new Set([...skillFiles.keys(), ...tracked])].sort();
  const rows = keys.map((key) => {
    const source = skillFiles.get(key);
    const from = source?.from;
    const to = join(ws, "_shared", key);
    const S = from ? sha(from) : null;
    const M = manifest.files[key]?.sha256 ?? null;
    const W = sha(to);
    return { key, path: `_shared/${key}`, source, from, to, S, M, W, state: toolkitState(S, M, W) };
  });
  // The version a file's manifest entry should carry, and whether its entry names the right add-on.
  const wanted = (row) => row.source?.version ?? version;
  const stale = (row) =>
    manifest.files[row.key].version !== wanted(row) ||
    manifest.files[row.key].addOn !== row.source?.addOn;
  const counts = {};
  for (const row of rows) counts[row.state] = (counts[row.state] ?? 0) + 1;
  console.log(
    `\nToolkit: ${Object.entries(counts)
      .map(([state, n]) => `${n} ${state}`)
      .join(", ")}`,
  );
  for (const row of rows.filter((r) => r.state !== "current")) {
    console.log(`  ${row.state.padEnd(8)} ${row.path}: ${HINTS[row.state]}`);
    if (row.state === "update" || row.state === "both" || row.state === "clash")
      printDiff(row.to, row.from, `workspace ${row.path}`, sourceLabel(row.from, addOns));
    if (row.state === "edited")
      printDiff(
        row.from,
        row.to,
        sourceLabel(row.from, addOns),
        `workspace ${row.path} (your edit)`,
      );
  }

  // Template.
  const missing = [];
  const differs = [];
  for (const [rel, from] of templateFiles(addOns)) {
    const to = join(ws, rel);
    if (!existsSync(to)) missing.push({ path: rel, from, to });
    else if (!STARTERS.has(rel) && !sameTemplateFile(rel, to, from))
      differs.push({ path: rel, from, to });
  }
  console.log(
    `\nTemplate: ${missing.length} missing, ${differs.length} different from the skill's template`,
  );
  for (const file of missing) console.log(`  missing  ${file.path}: --apply creates it`);
  for (const file of differs) {
    console.log(
      `  differs  ${file.path}: yours may be customized on purpose. Setup never changes it; merge what you want by hand`,
    );
    printDiff(file.to, file.from, `workspace ${file.path}`, sourceLabel(file.from, addOns));
  }

  const pending =
    rows.filter((r) => !["current", "edited", "deleted", "clash", "both"].includes(r.state))
      .length + missing.length;
  const stamps = rows.filter(
    (r) => ["current", "edited", "deleted"].includes(r.state) && r.S === r.M && stale(r),
  ).length;
  if (!options.apply) {
    if (pending)
      console.log(
        `\nNothing changed. ${pending} change${pending === 1 ? "" : "s"} to apply: run again with --apply${options.only.length ? "" : " (and --only <path> to apply some)"}.`,
      );
    else if (stamps)
      console.log(
        `\nNothing changed. ${stamps} file${stamps === 1 ? "" : "s"} already match${stamps === 1 ? "es" : ""} the skill's or an add-on's current version; --apply stamps the manifest.`,
      );
    else console.log("\nNothing to apply.");
    return;
  }

  // Apply.
  console.log("\nApplying:");
  let changed = 0;
  const done = (path, what) => {
    console.log(`  ${what.padEnd(9)} ${path}`);
    changed++;
  };
  for (const row of rows) {
    if (!selected(row.path)) continue;
    const entry = manifest.files[row.key];
    const take = () => {
      copy(row.from, row.to);
      manifest.files[row.key] = stamp(row.source, row.S);
    };
    const restamp = () => {
      if (!stale(row)) return;
      manifest.files[row.key] = stamp(row.source, entry.sha256);
      changed++;
    };
    switch (row.state) {
      case "current":
        restamp();
        break;
      case "new":
      case "update":
        take();
        done(row.path, "copied");
        break;
      case "matches":
        manifest.files[row.key] = stamp(row.source, row.S);
        done(row.path, "recorded");
        break;
      case "removed":
        delete manifest.files[row.key];
        done(row.path, "untracked");
        break;
      case "edited":
      case "deleted":
        if (options.force) {
          take();
          done(row.path, row.state === "deleted" ? "restored" : "replaced");
        } else if (row.S === row.M) restamp();
        break;
      case "both":
      case "clash":
        if (options.force) {
          take();
          done(row.path, "replaced");
        }
        break;
    }
  }
  for (const file of missing) {
    if (!selected(file.path) || !existsSync(file.from)) continue;
    copy(file.from, file.to);
    done(file.path, "created");
  }
  const versions = new Set(
    Object.values(manifest.files)
      .filter((f) => !f.addOn)
      .map((f) => f.version),
  );
  if (versions.size === 1 && versions.has(version)) manifest.version = version;
  // Record an add-on's version once every one of its files carries it.
  for (const addOn of addOns) {
    const own = Object.values(manifest.files).filter((f) => f.addOn === addOn.name);
    if (
      own.length &&
      own.every((f) => f.version === addOn.version) &&
      manifest.addOns[addOn.name] !== addOn.version
    ) {
      manifest.addOns[addOn.name] = addOn.version;
      changed++;
    } else if (
      !own.length &&
      !listFiles(join(addOn.root, "scripts")).length &&
      manifest.addOns[addOn.name] !== addOn.version
    ) {
      manifest.addOns[addOn.name] = addOn.version;
      changed++;
    }
  }
  if (changed) {
    writeManifest(manifestFile, manifest);
    console.log(`Updated ${shown(manifestFile)}: toolkit ${manifest.version}.`);
  } else console.log("  nothing to apply");
}

// --machine: whether this machine can make a video in <workspace>. Changes nothing.
// A cloned workspace has every text file and none of the machine state (node_modules, Chromium,
// config.local.json, the sign-in), so this checks the machine, not the files Git carries.
const tryRun = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", cwd });
  return r.status === 0 ? `${r.stdout}${r.stderr}`.trim() : null;
};
const firstLine = (text) => text?.split("\n")[0] ?? "";

// Each config value that still holds a <placeholder>, by its key path. Keys that start with _ are notes.
function placeholders(value, path = "") {
  if (typeof value === "string") return /<[^<>]+>/.test(value) ? [path] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => placeholders(v, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value)
      .filter(([key]) => !key.startsWith("_"))
      .flatMap(([key, v]) => placeholders(v, path ? `${path}.${key}` : key));
  }
  return [];
}

// screenplay-video's latest version on npm, or null when npm doesn't answer in a few seconds. One
// try, with no retries, because npm's own back-off would hold the check for a minute offline.
function latestScreenplay(ws) {
  const r = spawnSync("npm", ["view", "screenplay-video", "version", "--fetch-retries=0"], {
    encoding: "utf8",
    cwd: ws,
    timeout: 5000,
  });
  const version = r.status === 0 ? r.stdout.trim() : "";
  return /^\d+\.\d+\.\d+/.test(version) ? version : null;
}

// The command that installs a workspace without screenplay. A workspace whose package.json lists it
// installs from its lockfile, or its range. One that doesn't, as the template doesn't, adds the newest,
// and npm installs the template's other packages, such as Playwright, in the same run.
function installCommand(ws) {
  let pkg = {};
  try {
    pkg = JSON.parse(readFileSync(join(ws, "package.json"), "utf8"));
  } catch {
    // A missing or broken package.json lists nothing, so the install adds screenplay.
  }
  if (!pkg.devDependencies?.["screenplay-video"] && !pkg.dependencies?.["screenplay-video"])
    return INSTALL_SCREENPLAY;
  return existsSync(join(ws, "package-lock.json")) ? "npm ci" : "npm install";
}

function machineCheck(ws, wsArg) {
  const mac = process.platform === "darwin";
  const refs = shown(join(SKILL, "references"));
  const rows = [];
  // fix is a command, or a step to take, printed in the order the rows were added.
  const add = (section, ok, name, detail, fix) => rows.push({ section, ok, name, detail, fix });

  // The Record step reads the screenplay skills, so they come first: no take is right without them.
  add(
    "Skills",
    !siblings.missing.length,
    "screenplay skills",
    siblings.missing.length
      ? `${siblings.missing.join(", ")} missing`
      : "installed beside demo-video",
    siblings.install,
  );
  // The command line tools come first: Homebrew and python3 need them.
  const clt = mac ? tryRun("xcode-select", ["-p"]) : "";
  if (mac)
    add("Tools", !!clt, "Xcode command line tools", clt ?? "missing", "xcode-select --install");
  // On macOS, /usr/bin/python3 without the command line tools opens an install dialog, so ask xcode-select first.
  if (clt !== null) {
    const python = tryRun("python3", ["--version"]);
    add(
      "Tools",
      !!python,
      "Python 3",
      python ?? "missing",
      mac ? "xcode-select --install" : "install Python 3 with your package manager",
    );
    if (mac) {
      const swiftc = tryRun("xcrun", ["--find", "swiftc"]);
      add("Tools", !!swiftc, "swiftc", swiftc ? "found" : "missing", "xcode-select --install");
    } else add("Tools", true, "swiftc", "not on macOS: the privacy check can't run here");
  }
  const brewAt = rows.length;
  const brew = [];
  const nodeOk = atLeast(process.versions.node, NODE_MIN);
  add("Tools", nodeOk, `Node ${NODE_MIN} or later`, process.versions.node);
  if (!nodeOk) brew.push("node");
  const npm = tryRun("npm", ["--version"]);
  add("Tools", !!npm, "npm", npm ?? "missing", "reinstall Node, which brings npm");
  const ffmpeg = firstLine(tryRun("ffmpeg", ["-version"])).match(/version (\S+)/)?.[1];
  const ffprobe = tryRun("ffprobe", ["-version"]);
  add(
    "Tools",
    !!ffmpeg && !!ffprobe,
    "ffmpeg and ffprobe",
    ffmpeg ? (ffprobe ? ffmpeg : `${ffmpeg}, no ffprobe`) : "missing",
  );
  if (!ffmpeg || !ffprobe) brew.push("ffmpeg");
  // Required: Review's contact sheet runs on every take, and uv installs its Pillow on the fly.
  const uv = tryRun("uv", ["--version"]);
  add("Tools", !!uv, "uv", uv ?? "missing");
  if (!uv) brew.push("uv");
  if (brew.length) {
    const install = mac
      ? `brew install ${brew.join(" ")}`
      : `install ${brew.join(", ")} with your package manager`;
    for (const row of rows.slice(brewAt)) if (!row.ok && !row.fix) row.fix = install;
    if (mac && !tryRun("brew", ["--version"])) {
      rows.splice(brewAt, 0, {
        section: "Tools",
        ok: false,
        name: "Homebrew",
        detail: "missing",
        fix: '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"',
      });
    }
  }

  const section = `Workspace ${shown(ws)}`;
  const inWs = (cmd) => `${cmd}   (from ${shown(ws)})`;
  if (!existsSync(join(ws, "_shared/.toolkit.json"))) {
    add(
      section,
      false,
      "Workspace",
      "not set up",
      `node ${shown(join(SKILL, "scripts/setup.mjs"))} ${wsArg}`,
    );
  } else {
    const manifest = JSON.parse(readFileSync(join(ws, "_shared/.toolkit.json"), "utf8"));
    add(section, true, "Toolkit", manifest.version);
    const pkg = join(ws, "node_modules/screenplay-video/package.json");
    const installed = existsSync(pkg) ? JSON.parse(readFileSync(pkg, "utf8")).version : null;
    // The skill's steps describe the newest screenplay, so an older install can fail them. The network
    // only informs: offline, or when npm doesn't answer, the installed version passes.
    const latest = installed ? latestScreenplay(ws) : null;
    const current = !!installed && (!latest || atLeast(installed, latest));
    add(
      section,
      current,
      "screenplay",
      !installed
        ? "not installed"
        : !latest
          ? `${installed}; npm didn't answer, so it isn't compared with the latest`
          : current
            ? installed
            : `${installed}, older than the latest, ${latest}`,
      inWs(
        !installed
          ? installCommand(ws)
          : "npm i -D screenplay-video@latest, then npx screenplay session stop",
      ),
    );
    const chromium = existsSync(join(ws, "node_modules/playwright"))
      ? tryRun(
          "node",
          [
            "--input-type=module",
            "-e",
            "const { chromium } = await import('playwright'); console.log(chromium.executablePath())",
          ],
          ws,
        )
      : null;
    add(
      section,
      !!chromium && existsSync(chromium),
      "Chromium",
      chromium && existsSync(chromium) ? "downloaded" : "not downloaded",
      inWs("npx screenplay setup"),
    );

    const configFile = join(ws, "config.local.json");
    let config = null;
    if (!existsSync(configFile))
      add(
        section,
        false,
        "config.local.json",
        "missing",
        `copy config.example.json to config.local.json and fill it in, by ${refs}/setup.md step 4`,
      );
    else {
      try {
        config = JSON.parse(readFileSync(configFile, "utf8"));
      } catch (error) {
        add(
          section,
          false,
          "config.local.json",
          `isn't valid JSON: ${error.message}`,
          "fix config.local.json",
        );
      }
    }
    if (config) {
      const left = placeholders(config);
      add(
        section,
        !left.length,
        "config.local.json",
        left.length ? `placeholders left in ${left.join(", ")}` : "filled in",
        `replace the placeholders in config.local.json, by ${refs}/setup.md step 4`,
      );
      const sites = config.signin?.sites ?? [];
      if (!sites.length) add(section, true, "Sign-in", "no sites: public pages only");
      else {
        if (mac) {
          const chrome = [
            "/Applications/Google Chrome.app",
            join(process.env.HOME ?? "", "Applications/Google Chrome.app"),
          ].some(existsSync);
          add(
            section,
            chrome,
            "Google Chrome",
            chrome ? "installed" : "missing",
            "install Google Chrome and sign in to each site there",
          );
        }
        const state = existsSync(join(ws, "_shared/auth/local/state.json"));
        add(
          section,
          state,
          "Sign-in",
          state ? `saved for ${sites.length} site${sites.length === 1 ? "" : "s"}` : "not saved",
          inWs("npm run signin, which the user starts, since macOS asks for Keychain access"),
        );
      }
      for (const [key, label] of [
        ["tasteFile", "Taste file"],
        ["voiceFile", "Voice guide"],
      ]) {
        const rel = config.personal?.[key];
        const ok = !!rel && existsSync(join(ws, rel));
        add(
          section,
          ok,
          label,
          ok ? rel : rel ? `${rel} doesn't exist` : "not set",
          `run the interview, by ${refs}/personal-files.md`,
        );
      }
    }
  }

  console.log(`Machine check for ${shown(ws)}. It changes nothing.`);
  let last = "";
  for (const row of rows) {
    if (row.section !== last) console.log(`\n${(last = row.section)}`);
    console.log(`  ${row.ok ? "✓" : "✗"} ${row.name.padEnd(26)} ${row.detail}`);
  }
  const fixes = [...new Set(rows.filter((r) => !r.ok && r.fix).map((r) => r.fix))];
  if (!fixes.length) {
    console.log("\nReady: this machine can make a video here.");
    return 0;
  }
  console.log(`\nTo fix, in this order, then run this check again:`);
  fixes.forEach((fix, i) => console.log(`  ${i + 1}. ${fix}`));
  return 1;
}

// The screenplay skills missing from beside this one, and the command that installs them. A skill is
// often installed as a link, so this looks beside the folder setup.mjs was run from and beside the
// one the link points to.
function screenplaySkills() {
  const given = process.argv[1]
    ? dirname(dirname(dirname(resolve(process.argv[1]))))
    : dirname(SKILL);
  const folders = [...new Set([dirname(SKILL), given])];
  const missing = SCREENPLAY_SKILLS.filter(
    (name) => !folders.some((folder) => existsSync(join(folder, name, "SKILL.md"))),
  );
  // A skill in ~/.agents/skills or ~/.claude/skills is installed for the user, so its siblings need -g.
  const global = folders.some((folder) => dirname(dirname(folder)) === homedir());
  const install = `npx skills add kevmok/screenplay${global ? " -g" : ""} ${missing.map((name) => `--skill ${name}`).join(" ")}`;
  return { missing, install };
}

const options = parseArgs(process.argv.slice(2));
const ws = options.workspace;
const siblings = screenplaySkills();
if (siblings.missing.length && !options.machine)
  console.log(
    `The screenplay skills this skill reads to record aren't all installed beside it: ${siblings.missing.join(", ")} missing. Install them:\n  ${siblings.install}\n`,
  );
if (options.machine) process.exit(machineCheck(ws, options.workspaceArg));
if (ws === SKILL || ws.startsWith(`${SKILL}/`))
  fail("the workspace can't be inside the skill folder. Point it at videos/ in your own repo.");
const version = readVersion();
const addOns = readAddOns(options.addOns);
for (const addOn of addOns) {
  if (ws === addOn.root || ws.startsWith(`${addOn.root}/`))
    fail("the workspace can't be inside an add-on's folder. Point it at videos/ in your own repo.");
}
if (existsSync(join(ws, "_shared/.toolkit.json"))) check(ws, version, options, addOns);
else if (options.apply || options.force || options.only.length)
  fail(
    `${shown(ws)} has no _shared/.toolkit.json, so this is a first run. Run it without --apply, --force, or --only.`,
    2,
  );
else firstRun(ws, version, addOns);
