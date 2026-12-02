// Shared screenplay setup for every demo video: capture size, the house look, the saved
// sign-in, and local settings and secrets. Scenarios import { config, secrets, setting } and
// the default export. secrets and setting come from ./config.mjs, which reads config.local.json.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineScenario, withExplore } from "screenplay-video";
import { loadConfig } from "./config.mjs";

export { secrets, setting, tagged } from "./config.mjs";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Written by `npm run signin` in the videos workspace. A workspace that records only public pages
// has none, and its takes start signed out.
export const STATE = here("./auth/local/state.json");
const look = JSON.parse(readFileSync(here("./look.json"), "utf8"));

export const config = {
  viewport: { width: 1920, height: 1080, deviceScaleFactor: 2 },
  output: { width: 1920, height: 1080, fps: 60 },
  // screenplay stops on a storageState file that doesn't exist, so name it only when it does.
  browser: { ...(existsSync(STATE) ? { storageState: STATE } : {}), timeout: 30000 },
  ...look,
};

// The live session's setup. browser.storageState above already loads the saved sign-in; loading it
// here too costs nothing, and this is where a workspace with sign-in sites and no saved sign-in gets
// its warning. With no saved sign-in, the take starts signed out, which is all a public page needs.
export async function signIn(page: any) {
  if (existsSync(STATE)) return page.context().setStorageState(STATE);
  let sites: { name: string }[] = [];
  try {
    sites = loadConfig().signin?.sites ?? [];
  } catch {}
  if (sites.length) {
    console.warn(
      `No saved sign-in yet, so this take starts signed out. Before a take of ${sites.map((s) => s.name).join(" or ")}, run npm run signin in the videos workspace.`,
    );
  }
}

export default withExplore(
  defineScenario({ name: "base", ...config }, async () => {}),
  {
    pages: [],
    setup: signIn,
  },
);
