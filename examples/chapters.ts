// A walkthrough in four chapters. Each chapter is recorded as a take of its own, so one that
// fails is recorded again alone, and one render stitches them, with a title card naming each
// chapter and a YouTube chapter list next to the video. Record it with the demo app running:
//   (cd examples/demo-app && python3 -m http.server 4383)
//   node dist/cli.js record examples/chapters.ts
//   node dist/cli.js record examples/chapters.ts --chapter 3     # only chapter 3, into the same take
import { defineScenario, type Session } from "screenplay-video";
import base from "./harbor.js";

// `?build=5` keeps the build to 5 seconds.
const PROJECTS = "http://harbor.localhost:4383/?build=5#/";
const DASHBOARD = "http://harbor.localhost:4383/?build=5#/p/dashboard";

/**
 * Open the dashboard project afresh, off camera: where chapters 2 and 4 start. A change of hash
 * alone keeps the app's state, so the setup leaves the page first, and the chapter starts the
 * same whether the chapters before it ran or not.
 */
const onDashboard = (s: Session) => async () => {
  await s.goto("about:blank");
  await s.goto(DASHBOARD);
  await s.ready();
};

export default defineScenario(
  {
    ...base.config,
    name: "chapters",
    frame: {
      window: "macos",
      padding: 56,
      background: "linear-gradient(135deg, #161d45 0%, #3b3fc4 100%)",
    },
    zoom: { auto: false },
    chapters: { transition: "card" },
  },
  async (s) => {
    // Outside every chapter: runs before every take, off camera.
    await s.goto(PROJECTS);
    await s.ready();

    await s.chapter("Find the project", async () => {
      await s.caption("Three projects, one team");
      await s.wait(2400);
      await s.spotlight({ role: "link", name: /^dashboard(?![\w.])/ });
      await s.wait(1800);
      await s.spotlightOff();
      await s.click({ role: "link", name: /^dashboard(?![\w.])/ });
      await s.ready();
      await s.wait(800);
      await s.zoom({ role: "group", name: "Production status" });
      await s.wait(2000);
      await s.zoomOut();
      await s.wait(1200);
    });

    await s.chapter("Promote a preview", { setup: onDashboard(s) }, async () => {
      await s.wait(600);
      await s.click({ role: "button", name: "Promote dark-mode" });
      await s.zoom({ role: "dialog", name: "Promote dark-mode to production?" });
      await s.wait(1400);
      await s.click({ role: "button", name: "Promote to production" });
      await s.zoomOut();
      await s.caption("The build plays 4x faster");
      await s.lapse(4, () => s.waitFor({ text: "Deployed in", exact: false }, { timeout: 60000 }));
      await s.wait(2400);
    });

    // No setup: it starts where "Promote a preview" ends, with dark-mode live. Recorded alone,
    // chapter 2 is replayed off camera first.
    await s.chapter("Check the live deployment", async () => {
      await s.spotlight({ role: "group", name: "Live deployment" });
      await s.caption("dark-mode is live");
      await s.wait(2600);
      await s.spotlight({ role: "group", name: "Build results" });
      await s.wait(2600);
      await s.spotlightOff();
      await s.zoom({ role: "group", name: "Production status" });
      await s.wait(2000);
      await s.zoomOut();
      await s.wait(1200);
    });

    await s.chapter("Open the settings", { setup: onDashboard(s) }, async () => {
      await s.wait(600);
      await s.click({ role: "button", name: "Project settings" });
      await s.wait(600);
      await s.spotlight({ role: "menu", name: "Project settings" });
      await s.caption("Settings live in this menu");
      await s.wait(3000);
      await s.spotlightOff();
      await s.press("Escape");
      await s.wait(2600);
    });
  },
);
