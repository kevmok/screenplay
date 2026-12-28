import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCanvas, Image } from "@napi-rs/canvas";
import { Effect } from "effect";
import {
  brandKitToConfig,
  discoverBrandConfig,
  loadBrandFor,
  loadBrandWorkspace,
  resolveBrandKit,
} from "../src/brand/brand-config.js";
import {
  importDesignTokens,
  parseCssTokens,
  parseDtcgTokens,
  parseRadiusValue,
  parseTailwindThemeTokens,
} from "../src/brand/tokens.js";
import {
  clampLogoToSafeZone,
  containBrandedLayout,
  findActiveSubjectBox,
  isInsideRect,
  safeZoneCaptionOffset,
  safeZoneRect,
  solveReflowFrame,
} from "../src/brand/reflow.js";
import {
  buildPrefersColorSchemeHtml,
  buildSchemeVariantConfig,
  dualThemeVideoPath,
  parseThemesFlag,
  writeDualThemeBundle,
} from "../src/brand/dual-theme.js";
import {
  bestContrastInk,
  drawComposableCard,
  hasComposableCardFields,
  layoutComposableCard,
} from "../src/brand/cards.js";
import { lintBrand } from "../src/brand/brand-lint.js";
import { unsupportedByBlood } from "../src/compositor/blood-bridge.js";
import { planRender } from "../src/compositor/render.js";
import { resolveConfig } from "../src/config.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import { replay } from "../src/layout-log.js";
import { manifest } from "./helpers.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "screenplay-brand-reflow-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

/** Minimal 1x1 PNG buffer (red pixel) for card logo tests. */
const ONE_PX_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);

describe("design-token importers", () => {
  it("parses W3C DTCG JSON with $value/$type, aliases, and light/dark modes", async () => {
    const dtcg = JSON.stringify({
      brand: {
        $type: "color",
        indigo: { $value: "#4f46e5" },
      },
      color: {
        $type: "color",
        accent: { $value: "{brand.indigo}" },
        surface: {
          $value: "#f8fafc",
          $extensions: { mode: { light: "#f8fafc", dark: "#0f172a" } },
        },
        text: {
          $value: "#0f172a",
          $extensions: { mode: { light: "#0f172a", dark: "#f8fafc" } },
        },
        background: {
          $value: "#e2e8f0",
          $extensions: { mode: { light: "#e2e8f0", dark: "#020617" } },
        },
      },
      font: {
        $type: "fontFamily",
        sans: { $value: ["Geist", "Inter", "sans-serif"] },
      },
      radius: {
        $type: "dimension",
        card: { $value: "12px" },
      },
    });

    const parsed = await Effect.runPromise(parseDtcgTokens(dtcg));
    expect(parsed.source).toBe("dtcg");
    expect(parsed.light.accent).toBe("#4f46e5");
    expect(parsed.dark.accent).toBe("#4f46e5");
    expect(parsed.light.surface).toBe("#f8fafc");
    expect(parsed.dark.surface).toBe("#0f172a");
    expect(parsed.light.text).toBe("#0f172a");
    expect(parsed.dark.text).toBe("#f8fafc");
    expect(parsed.light.background).toBe("#e2e8f0");
    expect(parsed.dark.background).toBe("#020617");
    expect(parsed.light.font).toBe("Geist");
    expect(parsed.light.radius).toBe(12);
    expect(parsed.light.window?.dark).toBe(false);
    expect(parsed.dark.window?.dark).toBe(true);
    expect(parsed.palette).toContain("#4f46e5");
    expect(parsed.fonts).toContain("Geist");
  });

  it("parses CSS custom properties with :root, [data-theme=dark], .dark, and var() refs", () => {
    const css = `
      /* Light theme */
      :root {
        --brand-hue: #2563eb;
        --color-accent: var(--brand-hue);
        --color-surface: #ffffff;
        --color-text: #111827;
        --color-background: #f3f4f6;
        --font-sans: "Plus Jakarta Sans", system-ui, sans-serif;
        --radius-card: 0.75rem;
      }
      [data-theme="dark"] {
        --color-surface: #111827;
        --color-text: #f9fafb;
      }
      .dark {
        --color-background: #030712;
      }
    `;
    const parsed = parseCssTokens(css);
    expect(parsed.source).toBe("css");
    expect(parsed.light.accent).toBe("#2563eb");
    expect(parsed.dark.accent).toBe("#2563eb");
    expect(parsed.light.surface).toBe("#ffffff");
    expect(parsed.dark.surface).toBe("#111827");
    expect(parsed.light.text).toBe("#111827");
    expect(parsed.dark.text).toBe("#f9fafb");
    expect(parsed.light.background).toBe("#f3f4f6");
    expect(parsed.dark.background).toBe("#030712");
    expect(parsed.light.font).toBe("Plus Jakarta Sans");
    expect(parsed.light.radius).toBe(12);
  });

  it("parses Tailwind v4 @theme blocks with dark overrides", async () => {
    const css = `
      @import "tailwindcss";
      @theme {
        --color-accent: #10b981;
        --color-surface: #f8fafc;
        --color-text: #0f172a;
        --color-background: #e2e8f0;
        --font-sans: "Satoshi", sans-serif;
        --radius-md: 10px;
      }
      .dark {
        --color-surface: #0b1120;
        --color-text: #e2e8f0;
        --color-background: #020617;
      }
    `;
    const auto = await Effect.runPromise(importDesignTokens(css));
    const direct = parseTailwindThemeTokens(css);
    expect(auto.source).toBe("tailwind");
    expect(direct.light.accent).toBe("#10b981");
    expect(direct.dark.accent).toBe("#10b981");
    expect(direct.light.surface).toBe("#f8fafc");
    expect(direct.dark.surface).toBe("#0b1120");
    expect(direct.light.font).toBe("Satoshi");
    expect(direct.light.radius).toBe(10);
  });

  it("parses radius values and fails cleanly on invalid DTCG JSON", async () => {
    expect(parseRadiusValue("1.5rem")).toBe(24);
    expect(parseRadiusValue("8px")).toBe(8);
    expect(parseRadiusValue("full")).toBe(999);
    const err = await Effect.runPromise(Effect.flip(parseDtcgTokens("{bad json")));
    expect(err._tag).toBe("ConfigError");
  });
});

describe("workspace brand kit discovery and inheritance", () => {
  it("discovers screenplay.brand.json walking upward, resolves extends, tokens, and relative asset paths", async () => {
    const wsDir = join(tmpRoot, "workspace");
    const nestedDir = join(wsDir, "examples", "demo");
    const assetsDir = join(wsDir, "assets");
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(assetsDir, "logo-light.png"), ONE_PX_PNG);
    writeFileSync(join(assetsDir, "logo-dark.png"), ONE_PX_PNG);
    writeFileSync(join(assetsDir, "Brand.woff2"), Buffer.from("fake-font"));
    writeFileSync(
      join(assetsDir, "tokens.css"),
      `:root { --color-accent: #0ea5e9; --color-surface: #ffffff; --color-text: #0f172a; }
       .dark { --color-surface: #0f172a; --color-text: #f8fafc; }`,
    );

    const configPath = join(wsDir, "screenplay.brand.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        defaultBrand: "acme-pro",
        brands: {
          acme: {
            tokens: "assets/tokens.css",
            font: "assets/Brand.woff2",
            radius: 10,
            logo: { light: "assets/logo-light.png", dark: "assets/logo-dark.png" },
            light: { background: "#f1f5f9" },
            dark: { background: "#020617" },
          },
          "acme-pro": {
            extends: "acme",
            accent: "#8b5cf6",
            allowedColors: ["#8b5cf6", "#0f172a", "#f8fafc", "#ffffff", "#f1f5f9", "#020617"],
          },
        },
      }),
    );

    expect(discoverBrandConfig(nestedDir)).toBe(resolve(configPath));
    const resolved = await Effect.runPromise(loadBrandFor(nestedDir));
    expect(resolved).not.toBeNull();
    expect(resolved!.name).toBe("acme-pro");
    expect(resolved!.light.accent).toBe("#8b5cf6");
    expect(resolved!.dark.accent).toBe("#8b5cf6");
    expect(resolved!.light.surface).toBe("#ffffff");
    expect(resolved!.dark.surface).toBe("#0f172a");
    expect(resolved!.light.font).toBe(resolve(assetsDir, "Brand.woff2"));
    expect(resolved!.logo.light).toBe(resolve(assetsDir, "logo-light.png"));
    expect(resolved!.logo.dark).toBe(resolve(assetsDir, "logo-dark.png"));

    const lightPatch = brandKitToConfig(resolved!, "light");
    expect(lightPatch.frame?.logo).toBe(resolve(assetsDir, "logo-light.png"));
    expect(lightPatch.frame?.window).toEqual({ dark: false });
    const darkPatch = brandKitToConfig(resolved!, "dark");
    expect(darkPatch.frame?.logo).toBe(resolve(assetsDir, "logo-dark.png"));
    expect(darkPatch.frame?.window).toEqual({ dark: true });
  });

  it("loads screenplay.config.ts and detects inheritance cycles", async () => {
    const tsDir = join(tmpRoot, "ts-brand");
    mkdirSync(tsDir, { recursive: true });
    writeFileSync(
      join(tsDir, "screenplay.config.ts"),
      `export default {
        defaultBrand: "loopA",
        brands: {
          loopA: { extends: "loopB", accent: "#ff0000" },
          loopB: { extends: "loopA", accent: "#00ff00" },
        },
      };`,
    );
    const ws = await Effect.runPromise(loadBrandWorkspace(join(tsDir, "screenplay.config.ts")));
    const err = await Effect.runPromise(
      Effect.flip(resolveBrandKit(ws, "loopA", join(tsDir, "screenplay.config.ts"))),
    );
    expect(err._tag).toBe("ConfigError");
    expect(err.message).toMatch(/cycle/i);
  });
});

describe("subject-aware multi-aspect reflow and social safe zones", () => {
  it("tracks narrow targets cleanly in 9:16 and falls back to contain-branded for wide dialogs", () => {
    const W = 1080;
    const H = 1920;
    const vw = 1920;
    const vh = 1080;
    const contained = containBrandedLayout(W, H, vw, vh, 48, "reels");

    // Narrow button (220x48) fits cleanly inside the 9:16 crop width (~607.5 CSS px).
    const narrow = solveReflowFrame({
      mode: "auto",
      safeZone: "reels",
      outputWidth: W,
      outputHeight: H,
      viewportWidth: vw,
      viewportHeight: vh,
      content: contained.content,
      subjectBox: { x: 1400, y: 400, width: 220, height: 48 },
      focusPoint: { x: 1510, y: 424 },
    });
    expect(narrow.activeMode).toBe("track-element");
    expect(narrow.cam.scale).toBeGreaterThan(1.5);
    expect(narrow.cropInViewport.width).toBeLessThan(620);

    // Wide data table / dialog (1100x600) exceeds narrow 9:16 crop width -> contain-branded fallback.
    const wide = solveReflowFrame({
      mode: "auto",
      safeZone: "reels",
      outputWidth: W,
      outputHeight: H,
      viewportWidth: vw,
      viewportHeight: vh,
      content: contained.content,
      subjectBox: { x: 410, y: 240, width: 1100, height: 600 },
      focusPoint: { x: 960, y: 540 },
    });
    expect(wide.activeMode).toBe("contain-branded");
    expect(wide.reason).toBe("subject-wider-than-crop");
    expect(wide.cam.scale).toBe(1);
    expect(isInsideRect(contained.content, contained.safe)).toBe(true);
  });

  it("supports 1:1 and 4:5 aspects, forced modes, and platform safe-zone insets", () => {
    const sq = containBrandedLayout(1080, 1080, 1920, 1080, 40, "linkedin");
    const forced = solveReflowFrame({
      mode: "contain-branded",
      safeZone: "linkedin",
      outputWidth: 1080,
      outputHeight: 1080,
      viewportWidth: 1920,
      viewportHeight: 1080,
      content: sq.content,
      subjectBox: { x: 100, y: 100, width: 120, height: 40 },
      focusPoint: { x: 160, y: 120 },
    });
    expect(forced.activeMode).toBe("contain-branded");
    expect(forced.reason).toBe("forced");

    const tiktok = safeZoneRect(1080, 1920, "tiktok");
    expect(tiktok.y).toBeGreaterThan(200);
    expect(safeZoneCaptionOffset("shorts", "bottom", 0.06)).toBeGreaterThanOrEqual(0.24);
    expect(safeZoneCaptionOffset("none", "bottom", 0.06)).toBe(0.06);

    const clampedLogo = clampLogoToSafeZone(
      { x: 1020, y: 1850, w: 40, h: 40 },
      1080,
      1920,
      "reels",
    );
    expect(isInsideRect(clampedLogo, safeZoneRect(1080, 1920, "reels"))).toBe(true);
  });

  it("finds active dialog boxes from layout.jsonl and integrates with planRender", () => {
    const log = replay({ width: 1920, height: 1080 }, [
      {
        t: 0,
        why: "open-dialog",
        set: [["dialog", "Workspace Settings", 1, 300, 180, 1320, 720]],
        gone: [],
      },
    ]);
    const box = findActiveSubjectBox([], log, 50, { x: 500, y: 300 });
    expect(box).toEqual({ x: 300, y: 180, width: 1320, height: 720 });

    const cfg = resolveConfig(
      decodeUserConfigSync({
        output: { width: 1080, height: 1920, fps: 10, motionBlur: { enabled: false } },
        frame: { fit: "fill", reflow: "auto", safeZone: "reels" },
      }),
    );
    const plan = planRender(
      manifest([{ type: "mouse", t: 0, x: 500, y: 300 }], { duration: 500 }),
      cfg,
      log,
    );
    // Wide dialog in layout.jsonl triggers contain-branded (scale === 1).
    expect(plan.instructions[0].cam.scale).toBe(1);
    expect(plan.setup.captions.offset).toBeGreaterThanOrEqual(0.22);
  });
});

describe("dual light + dark capture helpers", () => {
  it("parses --themes flag, swaps window.dark and logos, and emits prefers-color-scheme HTML", async () => {
    expect(await Effect.runPromise(parseThemesFlag("light,dark"))).toEqual(["light", "dark"]);
    expect(await Effect.runPromise(parseThemesFlag("dark,dark,light"))).toEqual(["dark", "light"]);
    const bad = await Effect.runPromise(Effect.flip(parseThemesFlag("sepia")));
    expect(bad._tag).toBe("ConfigError");

    const brand = {
      name: "acme",
      sourcePath: "/tmp/screenplay.brand.json",
      light: {
        accent: "#2563eb",
        surface: "#ffffff",
        text: "#0f172a",
        background: "#f8fafc",
        logo: "/l.png",
        window: { dark: false },
      },
      dark: {
        accent: "#60a5fa",
        surface: "#0f172a",
        text: "#f8fafc",
        background: "#020617",
        logo: "/d.png",
        window: { dark: true },
      },
      logo: { light: "/l.png", dark: "/d.png" },
      allowedColors: [],
      allowedFonts: [],
    };
    const lightCfg = buildSchemeVariantConfig("light", { brand });
    const darkCfg = buildSchemeVariantConfig("dark", { brand });
    expect(lightCfg.browser?.colorScheme).toBe("light");
    expect(lightCfg.frame?.logo).toBe("/l.png");
    expect(lightCfg.frame?.window).toEqual({ dark: false });
    expect(darkCfg.browser?.colorScheme).toBe("dark");
    expect(darkCfg.frame?.logo).toBe("/d.png");
    expect(darkCfg.frame?.window).toEqual({ dark: true });

    const bundleDir = join(tmpRoot, "bundle");
    const lightVideo = dualThemeVideoPath(bundleDir, "Onboarding Flow", "light");
    const darkVideo = dualThemeVideoPath(bundleDir, "Onboarding Flow", "dark");
    expect(lightVideo.endsWith("Onboarding-Flow-light.mp4")).toBe(true);
    expect(darkVideo.endsWith("Onboarding-Flow-dark.mp4")).toBe(true);

    const { bundlePath, htmlPath } = writeDualThemeBundle(bundleDir, {
      name: "Onboarding Flow",
      brand: "acme",
      width: 1920,
      height: 1080,
      variants: [
        {
          scheme: "light",
          dir: join(bundleDir, "light"),
          manifest: join(bundleDir, "light/manifest.json"),
          video: lightVideo,
          windowDark: false,
        },
        {
          scheme: "dark",
          dir: join(bundleDir, "dark"),
          manifest: join(bundleDir, "dark/manifest.json"),
          video: darkVideo,
          windowDark: true,
        },
      ],
    });
    expect(existsSync(bundlePath)).toBe(true);
    const html = readFileSync(htmlPath, "utf8");
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html).toContain("Onboarding-Flow-light.mp4");
    expect(html).toContain("Onboarding-Flow-dark.mp4");

    const snippet = buildPrefersColorSchemeHtml({
      name: "demo",
      lightVideo: "demo-light.mp4",
      darkVideo: "demo-dark.mp4",
    });
    expect(snippet).toContain('class="sp-light"');
    expect(snippet).toContain('class="sp-dark"');
  });
});

describe("composable brand CTA cards", () => {
  it("computes layout bounds for centered and left-aligned cards and renders on Skia canvas", () => {
    const card = {
      title: "Ship faster with Screenplay",
      subtitle: "Automated demos in light and dark mode.",
      logo: "/tmp/logo.png",
      badge: "New in v0.8",
      ctaLabel: "Get started",
      ctaUrl: "screenplay.dev",
      align: "left" as const,
      alpha: 1,
    };
    expect(hasComposableCardFields(card)).toBe(true);
    expect(hasComposableCardFields({ title: "Plain", align: "center" })).toBe(false);
    expect(bestContrastInk("#f8fafc")).toBe("#0f172a");
    expect(bestContrastInk("#0f172a")).toBe("#ffffff");

    const canvas = createCanvas(640, 360);
    const ctx = canvas.getContext("2d");
    const layout = layoutComposableCard(card, 640, 360, {
      logoSize: { width: 120, height: 40 },
      measureText: (t, fs, w) => {
        ctx.font = `${w} ${fs}px sans-serif`;
        return ctx.measureText(t).width;
      },
    });
    expect(layout.badge?.text).toBe("NEW IN V0.8");
    expect(layout.logo).toBeDefined();
    expect(layout.ctaButton?.text).toBe("Get started");
    expect(layout.ctaUrl?.text).toBe("screenplay.dev");
    expect(layout.bounds.w).toBeGreaterThan(0);

    const img = new Image();
    img.src = ONE_PX_PNG;
    drawComposableCard(
      ctx,
      {
        width: 640,
        height: 360,
        font: "sans-serif",
        accent: "#4f46e5",
        text: "#ffffff",
        radius: 12,
        cardLogo: img as unknown as { width: number; height: number } & Record<string, unknown>,
      },
      card,
    );
    const pixels = ctx.getImageData(0, 0, 640, 360).data;
    let nonZero = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] > 0 || pixels[i + 1] > 0 || pixels[i + 2] > 0) nonZero++;
    }
    expect(nonZero).toBeGreaterThan(500);

    // Falls back cleanly to Skia when composable card fields are used.
    const cfg = resolveConfig({ cards: { outro: card } });
    expect(unsupportedByBlood(cfg)).toMatch(/Skia/i);
  });
});

describe("--strict-brand lint gate", () => {
  it("passes a compliant branded configuration", async () => {
    const cfg = resolveConfig({
      output: { width: 1920, height: 1080 },
      frame: {
        background: "#0f172a",
        logo: { path: "/tmp/logo.png", position: "top-left", margin: 32, height: 32 },
        pip: { path: "/tmp/cam.mp4", position: "bottom-right", size: 180, margin: 32 },
        safeZone: "none",
      },
      theme: {
        accent: "#2563eb",
        surface: "#0f172a",
        text: "#f8fafc",
        font: "/tmp/Brand.woff2",
      },
      cards: {
        outro: { title: "Try Acme", ctaLabel: "Launch", badge: "V2" },
      },
      chapters: {
        progressBar: { color: "#60a5fa", trackColor: "rgba(255,255,255,0.22)" },
      },
    });
    const brand = {
      name: "acme",
      sourcePath: "/tmp/screenplay.brand.json",
      light: {},
      dark: {},
      logo: {},
      allowedColors: ["#0f172a", "#2563eb", "#f8fafc"],
      allowedFonts: ["Brand"],
    };
    const report = await Effect.runPromise(lintBrand({ cfg, brand, strict: true }));
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
  });

  it("catches contrast failures, palette/font violations, logo/PiP collisions, and safe-zone breaches", async () => {
    const cfg = resolveConfig({
      output: { width: 1080, height: 1920 },
      frame: {
        background: "#b0b0b0",
        logo: { path: "/tmp/logo.png", position: "bottom-right", margin: 20, height: 48 },
        pip: { path: "/tmp/cam.mp4", position: "bottom-right", size: 180, margin: 20 },
        safeZone: "tiktok",
      },
      theme: {
        accent: "#777777", // Poor contrast with both #ffffff and #0f172a? Check ~4.48 vs white or ~4.6 vs dark.
        surface: "#cccccc",
        text: "#dddddd", // Fails label contrast severely.
        font: "/tmp/ComicSans.ttf",
      },
      captions: { position: "bottom", offset: 0.04 },
      cards: {
        outro: {
          title: "Low Contrast Headline",
          ctaLabel: "Click",
        },
      },
      chapters: {
        progressBar: { color: "#787878", trackColor: "#737373", position: "bottom" },
      },
    });
    const brand = {
      name: "strict",
      sourcePath: "/tmp/screenplay.brand.json",
      light: {},
      dark: {},
      logo: {},
      allowedColors: ["#000000", "#ffffff"],
      allowedFonts: ["Inter"],
    };
    const report = await Effect.runPromise(lintBrand({ cfg, brand, strict: true }));
    expect(report.ok).toBe(false);
    const codes = new Set(report.findings.map((f) => f.code));
    expect(codes.has("contrast-label")).toBe(true);
    expect(codes.has("contrast-card-title")).toBe(true);
    expect(codes.has("contrast-progress")).toBe(true);
    expect(codes.has("palette-disallowed")).toBe(true);
    expect(codes.has("font-disallowed")).toBe(true);
    expect(codes.has("logo-pip-collision")).toBe(true);
    expect(codes.has("safe-zone-logo")).toBe(true);
    expect(codes.has("safe-zone-pip")).toBe(true);
    expect(codes.has("safe-zone-caption")).toBe(true);
    expect(codes.has("safe-zone-progress")).toBe(true);
  });
});
