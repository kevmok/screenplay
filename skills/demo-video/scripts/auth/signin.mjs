#!/usr/bin/env node
// Signs screenplay in with your everyday Chrome's sessions.
//
// For each site in signin.sites in config.local.json, it copies the cookies from the Chrome
// profile named in browser.chromeProfile.
// If a session has expired, it opens the site in that profile, waits for Chrome to sign
// in again, and copies the fresh cookies. Then it adds the saved page data, opens every
// site in a fresh headless browser to prove the sign-in works, and saves local/state.json
// for screenplay. It prints site names and session lengths only, never cookie values. It runs on macOS only, because it
// reads Chrome's cookie key from the Keychain.
//
// Usage, from the videos workspace: npm run signin [-- --only "<site name>[,<site name>]"]
// --only signs in only the named sites, such as the ones a take opens, and keeps the saved sign-in of the rest.
// npm run signin -- --help prints this usage and the configured sites, and touches nothing.
// With no sites to sign in to, such as a workspace that records only public pages, it says so and exits
// before it reads anything from Chrome.
import { execFileSync, spawn } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { loadConfig, setting } from "../config.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const LOCAL = join(HERE, "local");
const STATE = join(LOCAL, "state.json");
const PAGE_DATA = join(LOCAL, "page-data.json");
const CHROME_DATA = join(homedir(), "Library/Application Support/Google/Chrome");
const CHROME_APP = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const NT_EPOCH_OFFSET = 11644473600; // seconds from 1601-01-01, Chrome's epoch, to 1970-01-01
const SAME_SITE = { "-1": "Lax", 0: "None", 1: "Lax", 2: "Strict" };
const USAGE =
  'Usage, from the videos workspace: npm run signin [-- --only "<site name>[,<site name>]"]';

function usageError(message) {
  console.error(`✗ ${message}\n${USAGE}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = { help: false, only: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--only" || arg.startsWith("--only=")) {
      const value = arg === "--only" ? argv[++i] : arg.slice("--only=".length);
      if (!value) usageError("--only needs one or more site names, separated by commas.");
      options.only = [
        ...(options.only ?? []),
        ...value
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean),
      ];
    } else usageError(`Unknown argument: ${arg}`);
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
// Read the list raw, so a placeholder in a site that --only leaves out doesn't matter.
const configured = loadConfig().signin?.sites ?? [];
if (!Array.isArray(configured)) usageError("signin.sites in config.local.json must be a list.");
const siteList = (list) => (list.length ? list.map((s) => s.name).join(", ") : "none");

if (options.help) {
  let profile;
  try {
    profile = `"${setting("browser.chromeProfile")}"`;
  } catch {
    profile = "not set";
  }
  console.log(USAGE);
  console.log(
    "Copies each site's cookies from Chrome, renews expired sessions there, proves each site in headless",
  );
  console.log(
    "Chromium, and saves _shared/auth/local/state.json for screenplay. Settings: browser.chromeProfile and",
  );
  console.log(
    "signin.sites in config.local.json. --only signs in only the named sites and keeps the others' saved sign-in.",
  );
  const sitesText = configured.length
    ? configured
        .map((s) => `${s.name} (at least ${s.session?.minMinutes ?? "?"} minutes)`)
        .join(", ")
    : "none, so there's nothing to sign in to (public pages only)";
  console.log(`Chrome profile: ${profile}. Sites: ${sitesText}.`);
  process.exit(0);
}

let chosen = configured;
if (options.only) {
  const unknown = options.only.filter(
    (name) => !configured.some((s) => s.name.toLowerCase() === name.toLowerCase()),
  );
  if (unknown.length) {
    usageError(
      `--only names ${unknown.map((n) => `"${n}"`).join(", ")}, which signin.sites in config.local.json doesn't have. Sites: ${siteList(configured)}.`,
    );
  }
  chosen = configured.filter((s) =>
    options.only.some((name) => s.name.toLowerCase() === name.toLowerCase()),
  );
}
if (!chosen.length) {
  console.log(
    "No sites in signin.sites in config.local.json, so there's nothing to sign in to, and Chrome wasn't read.",
  );
  console.log(
    "Takes of public pages need no saved sign-in. See the sign-in reference in the demo-video skill.",
  );
  process.exit(0);
}
// setting() stops on a leftover <placeholder> in a site it's about to use, and names it.
const sites = chosen.map((s) => {
  try {
    return setting(`signin.sites.${configured.indexOf(s)}`);
  } catch (error) {
    fail(`The "${s.name}" site: ${error.message}`);
  }
});
let chromeProfile;
try {
  chromeProfile = setting("browser.chromeProfile");
} catch (error) {
  fail(error.message);
}
if (process.platform !== "darwin") {
  console.error(
    "✗ npm run signin copies cookies from Chrome on macOS, and this isn't macOS. See the sign-in reference in the demo-video skill for the alternatives.",
  );
  process.exit(1);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shortUrl = (url) => {
  try {
    const u = new URL(url);
    return u.host + u.pathname;
  } catch {
    return url;
  }
};
const duration = (minutes) =>
  minutes == null
    ? "an unknown time"
    : minutes === Infinity
      ? "an open-ended time"
      : minutes >= 120
        ? `${Math.floor(minutes / 60)} hours`
        : `${Math.max(0, Math.round(minutes))} minutes`;

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function chromeProfileDir() {
  if (!existsSync(join(CHROME_DATA, "Local State")))
    fail("Google Chrome isn't set up on this Mac.");
  const localState = JSON.parse(readFileSync(join(CHROME_DATA, "Local State"), "utf8"));
  const profiles = localState.profile?.info_cache ?? {};
  const match = Object.entries(profiles).find(
    ([dir, info]) => dir === chromeProfile || info.name === chromeProfile,
  );
  if (!match)
    fail(
      `No Chrome profile named "${chromeProfile}". Profiles: ${Object.values(profiles)
        .map((p) => p.name)
        .join(", ")}`,
    );
  return match[0];
}

function chromeCookieFile(profileDir) {
  const candidates = [
    join(CHROME_DATA, profileDir, "Cookies"),
    join(CHROME_DATA, profileDir, "Network", "Cookies"),
  ];
  const file = candidates.find((candidate) => existsSync(candidate));
  if (!file)
    fail(
      `Chrome profile "${chromeProfile}" has no cookie file yet. Open Chrome with that profile, sign in to the sites, and run npm run signin again.`,
    );
  return file;
}

// Chrome encrypts cookie values with a key kept in the macOS Keychain.
function chromeCookieKey() {
  let password;
  try {
    password = execFileSync(
      "/usr/bin/security",
      ["-q", "find-generic-password", "-w", "-a", "Chrome", "-s", "Chrome Safe Storage"],
      {
        stdio: ["ignore", "pipe", "ignore"],
      },
    )
      .toString()
      .trim();
  } catch {
    fail(
      "Couldn't read Chrome's cookie key from the Keychain. Allow access to \"Chrome Safe Storage\" when macOS asks, then run npm run signin again.",
    );
  }
  return pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
}

function decrypt(encrypted, key, dbVersion) {
  const data = Buffer.from(encrypted ?? []);
  if (data.subarray(0, 3).toString() !== "v10") return null;
  try {
    const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
    let plain = Buffer.concat([decipher.update(data.subarray(3)), decipher.final()]);
    if (dbVersion >= 24) plain = plain.subarray(32); // newer Chrome prepends a SHA-256 of the host
    return plain.toString("utf8");
  } catch {
    return null; // skip a cookie that won't decrypt
  }
}

// Reads a copy of the profile's cookie database, so Chrome's lock on the original doesn't matter.
function readCookies(cookieFile, hosts, key) {
  const tmp = mkdtempSync(join(tmpdir(), "signin-"));
  try {
    const copy = join(tmp, "Cookies");
    copyFileSync(cookieFile, copy);
    const db = new DatabaseSync(copy, { readOnly: true });
    const dbVersion = Number(
      db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value ?? 0,
    );
    const rows = db
      .prepare(
        `SELECT host_key, name, path, value, encrypted_value, has_expires, is_secure, is_httponly, samesite,
                CAST(expires_utc / 1000000 AS INTEGER) AS expires_s
           FROM cookies WHERE host_key IN (${hosts.map(() => "?").join(", ")})`,
      )
      .all(...hosts);
    db.close();
    const now = Date.now() / 1000;
    const cookies = [];
    for (const row of rows) {
      const expires = row.has_expires ? row.expires_s - NT_EPOCH_OFFSET : -1;
      if (expires !== -1 && expires < now) continue;
      const value = row.value || decrypt(row.encrypted_value, key, dbVersion);
      if (value == null) continue;
      const secure = Boolean(row.is_secure);
      const sameSite =
        SAME_SITE[row.samesite] === "None" && !secure ? "Lax" : (SAME_SITE[row.samesite] ?? "Lax");
      cookies.push({
        name: row.name,
        value,
        domain: row.host_key,
        path: row.path,
        expires,
        httpOnly: Boolean(row.is_httponly),
        secure,
        sameSite,
      });
    }
    return cookies;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Minutes until the site's session ends, read from its session cookie. null means no session.
function sessionMinutes(site, cookies) {
  const { jwtCookie, cookie } = site.session;
  const found = cookies.find((c) => c.name === (jwtCookie ?? cookie));
  if (!found) return null;
  if (!jwtCookie) return found.expires === -1 ? Infinity : (found.expires - Date.now() / 1000) / 60;
  try {
    const { exp } = JSON.parse(Buffer.from(found.value.split(".")[1], "base64url").toString());
    return typeof exp === "number" ? (exp - Date.now() / 1000) / 60 : Infinity;
  } catch {
    return Infinity; // an unreadable token is left to the headless check
  }
}

const isFresh = (site, cookies) => (sessionMinutes(site, cookies) ?? -1) >= site.session.minMinutes;
const fingerprint = (site, cookies) =>
  createHash("sha256")
    .update(
      cookies.find((c) => c.name === (site.session.jwtCookie ?? site.session.cookie))?.value ?? "",
    )
    .digest("hex");

// Opens the site in your Chrome profile and waits for Chrome to sign in again.
async function refreshInChrome(site, before, timeoutSeconds = 150) {
  if (!existsSync(CHROME_APP)) fail(`Google Chrome isn't at ${CHROME_APP}.`);
  console.log(
    `${site.name}: refreshing the session in Chrome (profile "${chromeProfile}"). You can close that tab afterward.`,
  );
  const chrome = spawn(CHROME_APP, [`--profile-directory=${profileDir}`, site.url], {
    detached: true,
    stdio: "ignore",
  });
  chrome.on("error", (error) => console.error(`  Couldn't open Chrome: ${error.message}`));
  chrome.unref();
  for (let waited = 0; waited < timeoutSeconds; waited += 5) {
    await sleep(5000);
    const cookies = readCookies(cookieFile, site.cookieHosts, key);
    if (isFresh(site, cookies) && fingerprint(site, cookies) !== before) return cookies;
  }
  return null;
}

async function opens(page, site) {
  const { css, role, name } = site.ready;
  const target = css
    ? page.locator(css)
    : page.getByRole(role, { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") });
  for (let attempt = 1; attempt <= 2; attempt++) {
    await page.goto(site.url, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    if (
      await target
        .first()
        .waitFor({ timeout: 45000 })
        .then(
          () => true,
          () => false,
        )
    )
      return true;
  }
  return false;
}

mkdirSync(LOCAL, { recursive: true, mode: 0o700 });
chmodSync(LOCAL, 0o700);
const profileDir = chromeProfileDir();
const cookieFile = chromeCookieFile(profileDir);
const key = chromeCookieKey();
const savedPageData = existsSync(PAGE_DATA)
  ? JSON.parse(readFileSync(PAGE_DATA, "utf8")).origins
  : [];

// 1. Copy each site's cookies from Chrome, refreshing an expired session there first.
const found = new Map();
for (const site of sites) {
  let cookies = readCookies(cookieFile, site.cookieHosts, key);
  if (!isFresh(site, cookies)) {
    cookies = await refreshInChrome(site, fingerprint(site, cookies));
    if (!cookies) {
      const left = sessionMinutes(site, readCookies(cookieFile, site.cookieHosts, key));
      fail(
        left > 0
          ? `${site.name}: the session in Chrome has ${duration(left)} left, under the ${site.session.minMinutes} minutes in config.local.json, and opening the site didn't renew it. Sign out of ${site.url} in Chrome and back in, or lower minMinutes.`
          : `${site.name}: Chrome isn't signed in. Sign in at ${site.url} in Chrome (profile "${chromeProfile}"), then run npm run signin again.`,
      );
    }
  }
  found.set(site.name, cookies);
}

// 2. Prove the sign-in in a fresh headless browser, with the saved page data added.
const unique = (cookies) => [
  ...new Map(cookies.map((c) => [`${c.domain}|${c.name}|${c.path}`, c])).values(),
];
const origins = savedPageData.filter((o) => sites.some((s) => s.pageData?.includes(o.origin)));
// Loaded here, so --help and a workspace with no sites need no packages.
const { chromium } = await import("playwright");
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  storageState: { cookies: unique([...found.values()].flat()), origins },
  viewport: { width: 1920, height: 1080 },
});
let failed = false;
for (const site of sites) {
  const page = await context.newPage();
  let ok = await opens(page, site);
  if (!ok) {
    // Chrome's cookie can look current after the server has already ended the session.
    const cookies = await refreshInChrome(site, fingerprint(site, found.get(site.name)), 60);
    if (cookies) {
      found.set(site.name, cookies);
      await context.addCookies(cookies);
      ok = await opens(page, site);
    }
  }
  if (ok) {
    console.log(
      `✓ ${site.name}: signed in, session good for ${duration(sessionMinutes(site, found.get(site.name)))}`,
    );
    continue;
  }
  failed = true;
  const shot = join(LOCAL, `failed-${site.name.toLowerCase().replace(/\W+/g, "-")}.png`);
  await page.screenshot({ path: shot });
  console.log(
    `✗ ${site.name}: not signed in. The page ended at ${shortUrl(page.url())}. Screenshot: ${relative(process.cwd(), shot)}`,
  );
  if (!origins.some((o) => site.pageData?.includes(o.origin))) {
    console.log(
      `  There's no saved page data for ${site.name} yet. See "First run without saved page data" in the demo-video skill's references/sign-in.md.`,
    );
  }
}

// With --only, the other sites keep what the saved state already holds for them.
function mergeSaved(fresh) {
  if (!options.only || !existsSync(STATE)) return fresh;
  const saved = JSON.parse(readFileSync(STATE, "utf8"));
  const hosts = new Set(sites.flatMap((s) => s.cookieHosts));
  const key = (c) => `${c.domain}|${c.name}|${c.path}`;
  const freshCookies = new Set(fresh.cookies.map(key));
  const freshOrigins = new Set(fresh.origins.map((o) => o.origin));
  return {
    cookies: [
      ...(saved.cookies ?? []).filter((c) => !hosts.has(c.domain) && !freshCookies.has(key(c))),
      ...fresh.cookies,
    ],
    origins: [
      ...(saved.origins ?? []).filter((o) => !freshOrigins.has(o.origin)),
      ...fresh.origins,
    ],
  };
}

// 3. Save the proven state for screenplay, and keep its page data for next time.
if (!failed) {
  const state = await context.storageState({ indexedDB: true });
  const keepAll = new Set(configured.flatMap((s) => s.pageData ?? []));
  const keepNow = new Set(sites.flatMap((s) => s.pageData ?? []));
  const pageData = [
    ...savedPageData.filter((o) => keepAll.has(o.origin) && !keepNow.has(o.origin)),
    ...state.origins.filter((o) => keepNow.has(o.origin)),
  ];
  writeFileSync(STATE, JSON.stringify(mergeSaved(state)), { mode: 0o600 });
  writeFileSync(PAGE_DATA, JSON.stringify({ origins: pageData }), { mode: 0o600 });
  chmodSync(STATE, 0o600);
  chmodSync(PAGE_DATA, 0o600);
  console.log(`Saved the sign-in for screenplay: ${relative(process.cwd(), STATE)}`);
}
await browser.close();
process.exit(failed ? 1 : 0);
