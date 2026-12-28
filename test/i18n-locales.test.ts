import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, assert, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import * as canvasMod from "@napi-rs/canvas";
import { resolveConfig, withThemeFontFrom } from "../src/config.js";
import { fontsDir, overlayFont, themeFaces, themeFontPaths } from "../src/compositor/fonts.js";
import { formatSubtitles, sidecarFile } from "../src/compositor/subtitles.js";
import { checkTheme } from "../src/compositor/theme.js";
import { clipKey, voiceoverCacheDir } from "../src/compositor/voiceover.js";
import { readingTime } from "../src/compositor/plan.js";
import {
  applyLocaleConfig,
  isCjkLocale,
  isRtlLocale,
  loadCatalog,
  localeDirection,
  localizeCards,
  localizeManifest,
  localizeOverlayEdits,
  resolveLocalizedTarget,
  t,
  withLocaleContext,
} from "../src/i18n/catalog.js";
import {
  displayWidth,
  eastAsianWidth,
  estimateTextWidth,
  segmentWords,
  wrapText,
} from "../src/i18n/segmenter.js";
import {
  isolateBidi,
  lintSubtitleCues,
  localeReadingTime,
  LRI,
  PDI,
  RLI,
} from "../src/i18n/subtitles-i18n.js";
import { localizedOutputFile, parseLocalesFlag, planLocaleMatrix } from "../src/i18n/matrix.js";
import { decodeUserConfig } from "../src/schema/config.js";
import { manifest } from "./helpers.js";

const tmp = mkdtempSync(join(tmpdir(), "screenplay-i18n-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const CATALOG = {
  en: {
    "promote.btn": "Promote",
    step1: "Click Promote to ship to production",
    narration1: "Now let us promote this release.",
    "callout.hint": "Live cluster",
    "intro.title": "Launch Demo",
  },
  de: {
    "promote.btn": "Hochstufen",
    step1: "Klicken Sie auf Hochstufen, um in Produktion zu gehen",
    narration1: "Jetzt stufen wir dieses Release für die Produktionsumgebung hoch.",
    "callout.hint": "Live-Cluster",
    "intro.title": "Launch-Demo",
  },
  ja: {
    "promote.btn": "昇格",
    step1: "昇格をクリックして本番環境へ反映します",
    narration1: "本番環境へ昇格します。",
    "callout.hint": "本番クラスタ",
    "intro.title": "リリースデモ",
  },
  ar: {
    "promote.btn": "ترقية",
    step1: "اضغط على ترقية للنشر إلى Screenplay",
    narration1: "الآن نقوم بترقية هذا الإصدار.",
    "callout.hint": "المجموعة المباشرة",
    "intro.title": "عرض الإطلاق",
  },
  zh: {
    "promote.btn": "发布",
  },
  "zh-Hant": {
    "promote.btn": "發佈",
  },
};

describe("i18n catalog & locale-keyed targets", () => {
  it("resolves t() with active locale context, BCP 47 fallback, and explicit fallback", () => {
    assert.strictEqual(
      withLocaleContext({ catalog: CATALOG, locale: "de", defaultLocale: "en" }, () =>
        t("promote.btn"),
      ),
      "Hochstufen",
    );
    assert.strictEqual(
      withLocaleContext({ catalog: CATALOG, locale: "zh-Hant-TW", defaultLocale: "en" }, () =>
        t("promote.btn"),
      ),
      "發佈",
    );
    assert.strictEqual(
      withLocaleContext({ catalog: CATALOG, locale: "zh-Hans", defaultLocale: "en" }, () =>
        t("promote.btn"),
      ),
      "发布",
    );
    assert.strictEqual(
      withLocaleContext({ catalog: CATALOG, locale: "ja", defaultLocale: "en" }, () =>
        t("missing.key", "Fallback label"),
      ),
      "Fallback label",
    );
    assert.strictEqual(
      withLocaleContext({ catalog: CATALOG, locale: "ja", defaultLocale: "en" }, () => t("step1")),
      "昇格をクリックして本番環境へ反映します",
    );
  });

  it("isolates concurrent locale contexts via AsyncLocalStorage", async () => {
    const [de, ja, ar] = await Promise.all([
      withLocaleContext({ catalog: CATALOG, locale: "de", defaultLocale: "en" }, async () => {
        await Promise.resolve();
        return t("promote.btn");
      }),
      withLocaleContext({ catalog: CATALOG, locale: "ja", defaultLocale: "en" }, async () => {
        await Promise.resolve();
        return t("promote.btn");
      }),
      withLocaleContext({ catalog: CATALOG, locale: "ar", defaultLocale: "en" }, async () => {
        await Promise.resolve();
        return t("promote.btn");
      }),
    ]);
    assert.deepStrictEqual([de, ja, ar], ["Hochstufen", "昇格", "ترقية"]);
  });

  it.effect("loads and validates JSON catalogs with Schema", () =>
    Effect.gen(function* () {
      const file = join(tmp, "catalog.json");
      writeFileSync(file, JSON.stringify(CATALOG));
      const loaded = yield* loadCatalog(file);
      assert.strictEqual(loaded?.ja?.["promote.btn"], "昇格");

      const badFile = join(tmp, "bad.json");
      writeFileSync(badFile, '{"en":{"k":123}}');
      const err = yield* Effect.flip(loadCatalog(badFile));
      assert.strictEqual(err._tag, "ConfigError");

      const missing = yield* Effect.flip(loadCatalog(join(tmp, "nope.json")));
      assert.strictEqual(missing._tag, "ConfigError");
    }),
  );

  it("resolves locale keys in role/text targets and generates post-capture edits", () => {
    assert.deepStrictEqual(
      resolveLocalizedTarget({ role: "button", name: "promote.btn" }, CATALOG, "ja", "en"),
      { role: "button", name: "昇格" },
    );
    assert.deepStrictEqual(resolveLocalizedTarget({ text: "Promote" }, CATALOG, "de", "en"), {
      text: "Hochstufen",
    });

    const m = manifest(
      [
        { type: "caption", t: 100, text: "Click Promote to ship to production" },
        { type: "say", t: 200, text: "narration1" },
        { type: "callout", t: 300, id: "c1", target: "x", text: "Live cluster" },
      ],
      { duration: 4000 },
    );
    const edits = localizeOverlayEdits(m, CATALOG, "de", "en");
    assert.deepStrictEqual(edits, [
      { caption: 1, text: CATALOG.de.step1 },
      { callout: 1, text: CATALOG.de["callout.hint"] },
    ]);

    const localized = localizeManifest(m, CATALOG, "ja", "en");
    const cap = localized.events.find((e) => e.type === "caption") as { text: string } | undefined;
    const say = localized.events.find((e) => e.type === "say") as { text: string } | undefined;
    const call = localized.events.find((e) => e.type === "callout") as { text: string } | undefined;
    assert.strictEqual(cap?.text, CATALOG.ja.step1);
    assert.strictEqual(say?.text, CATALOG.ja.narration1);
    assert.strictEqual(call?.text, CATALOG.ja["callout.hint"]);
    // Original manifest stays untouched.
    const origCap = m.events.find((e) => e.type === "caption") as { text: string } | undefined;
    assert.strictEqual(origCap?.text, "Click Promote to ship to production");

    const cards = localizeCards(
      { intro: { title: "Launch Demo", subtitle: "callout.hint" } },
      CATALOG,
      "ar",
      "en",
    );
    assert.strictEqual(cards.intro && cards.intro.title, "عرض الإطلاق");
    assert.strictEqual(cards.intro && cards.intro.subtitle, "المجموعة المباشرة");
  });

  it("detects RTL/CJK locales and validates i18n config schema", () => {
    assert.strictEqual(isRtlLocale("ar"), true);
    assert.strictEqual(isRtlLocale("he-IL"), true);
    assert.strictEqual(isRtlLocale("en", { dir: "rtl" }), true);
    assert.strictEqual(isRtlLocale("de"), false);
    assert.strictEqual(localeDirection("ar"), "rtl");
    assert.strictEqual(isCjkLocale("ja-JP"), true);
    assert.strictEqual(isCjkLocale("zh-Hant"), true);
    assert.strictEqual(isCjkLocale("ko"), true);
    assert.strictEqual(isCjkLocale("fr"), false);
  });

  it.effect("decodes i18n and font fallback stack via UserScenarioConfig schema", () =>
    Effect.gen(function* () {
      const parsed = yield* decodeUserConfig({
        theme: { font: ["a.woff2", "b.woff2"] },
        i18n: {
          defaultLocale: "en",
          locales: {
            de: { dir: "ltr", font: "de.woff2", voiceover: { voice: "Anna" }, subtitles: "vtt" },
            ar: { dir: "rtl", font: ["ar.woff2", "fallback.woff2"], subtitles: ["vtt", "srt"] },
          },
          catalog: CATALOG,
        },
      });
      assert.deepStrictEqual(parsed.theme?.font, ["a.woff2", "b.woff2"]);
      assert.strictEqual(parsed.i18n?.locales?.ar?.dir, "rtl");
    }),
  );
});

describe("Intl.Segmenter wrapping & East Asian width", () => {
  const measure = (s: string) => estimateTextWidth(s, 20);

  it("estimates East Asian width accurately", () => {
    assert.strictEqual(eastAsianWidth("A".codePointAt(0)!), 1);
    assert.strictEqual(eastAsianWidth("漢".codePointAt(0)!), 2);
    assert.strictEqual(eastAsianWidth("あ".codePointAt(0)!), 2);
    assert.strictEqual(eastAsianWidth("한".codePointAt(0)!), 2);
    assert.strictEqual(eastAsianWidth(RLI.codePointAt(0)!), 0);
    assert.strictEqual(eastAsianWidth(PDI.codePointAt(0)!), 0);
    assert.strictEqual(displayWidth("A漢"), 3);
    assert.ok(estimateTextWidth("漢字", 20) > estimateTextWidth("ab", 20));
  });

  it("wraps CJK text without overflowing maxW", () => {
    const ja = "新しいプロジェクトを作成して本番環境にデプロイします。";
    const maxW = 140;
    const lines = wrapText(measure, ja, maxW, "ja");
    assert.ok(lines.length >= 3, `expected >=3 wrapped lines, got ${lines.length}`);
    for (const line of lines) {
      assert.ok(measure(line) <= maxW, `line overflowed (${measure(line)} > ${maxW}): ${line}`);
    }
    assert.ok(segmentWords("日本語テスト", "ja").length >= 2);
  });

  it("wraps unspaced long Chinese, German compound, Arabic, and Hebrew text within maxW", () => {
    const samples: [string, string, number][] = [
      ["zh", "一键发布到生产环境并自动监控所有服务状态", 120],
      ["de", "Anwendungsbereitstellungskonfigurationsdatei", 160],
      ["ar", "اضغط على زر الترقية لنشر التغييرات إلى بيئة الإنتاج", 160],
      ["he", "לחץ על כפתור השדרוג כדי לפרסם את השינויים", 160],
    ];
    for (const [loc, text, maxW] of samples) {
      const lines = wrapText(measure, text, maxW, loc);
      assert.ok(lines.length >= 2, `${loc} should wrap onto multiple lines`);
      for (const line of lines) {
        assert.ok(
          measure(line) <= maxW,
          `${loc} line overflowed (${measure(line)} > ${maxW}): ${line}`,
        );
      }
    }
  });
});

describe("multi-font fallback stacks", () => {
  const interMedium = join(fontsDir(), "Inter-Medium.woff2");
  const interBold = join(fontsDir(), "Inter-Bold.woff2");

  it("normalizes theme.font arrays and builds ordered CSS font lists", () => {
    assert.deepStrictEqual(themeFontPaths(undefined), []);
    assert.deepStrictEqual(themeFontPaths("a.ttf"), ["a.ttf"]);
    assert.deepStrictEqual(themeFontPaths(["a.ttf", "b.ttf", "a.ttf"]), ["a.ttf", "b.ttf"]);
    assert.strictEqual(themeFaces([interMedium, interBold]).length, 2);

    const css = overlayFont([interMedium, interBold]);
    assert.ok(css.includes("Screenplay Theme"));
    assert.ok(css.includes("Hiragino Sans"));
    assert.ok(css.includes("Geeza Pro"));
    assert.ok(css.includes("Arial Hebrew"));

    const abs = withThemeFontFrom({ theme: { font: ["a.woff2", "/abs/b.woff2"] } }, "/base");
    assert.deepStrictEqual(abs.theme?.font, ["/base/a.woff2", "/abs/b.woff2"]);
  });

  it.effect("validates glyph coverage across the union of a font stack", () =>
    Effect.gen(function* () {
      const warnings = yield* checkTheme(
        { font: [interMedium, interBold] },
        "Hello World 123",
        canvasMod,
      );
      assert.deepStrictEqual(warnings, []);

      const err = yield* Effect.flip(
        checkTheme({ font: [interMedium, interBold] }, "Pay 你好", canvasMod),
      );
      assert.strictEqual(err._tag, "RenderError");
      expect(err.message).toContain("theme.font [");
      expect(err.message).toContain("你");
    }),
  );
});

describe("locale-aware reading time, CPS linter & BiDi subtitles", () => {
  it("uses ~5 chars/sec for CJK and ~16 chars/sec for Latin/German/Arabic", () => {
    const ja = "本番環境へデプロイします"; // 12 chars -> ~900 + 2400 = 3300 ms
    const en = "Deploy to production"; // 18 non-space chars -> ~900 + 1125 = 2025 ms
    assert.ok(localeReadingTime(ja, "ja") > localeReadingTime(en, "en"));
    assert.strictEqual(readingTime(ja), localeReadingTime(ja));
    assert.strictEqual(localeReadingTime("发布到生产", "zh"), 1900);
    assert.strictEqual(localeReadingTime("배포합니다", "ko"), 1900);
    assert.ok(localeReadingTime("مرحبًا بك في النظام", "ar") >= 1800);
  });

  it("emits CPS and line-length warnings using script-appropriate thresholds", () => {
    const jaWarnings = lintSubtitleCues(
      [
        {
          start: 0,
          end: 1000,
          text: "これはとても長い日本語の字幕テキストであり二十文字を超えます",
        },
      ],
      "ja",
    );
    assert.ok(jaWarnings.some((w) => w.kind === "cps"));
    assert.ok(jaWarnings.some((w) => w.kind === "line-length"));

    const enOk = lintSubtitleCues([{ start: 0, end: 4000, text: "Click Promote now." }], "en");
    assert.deepStrictEqual(enOk, []);

    const enFast = lintSubtitleCues(
      [{ start: 0, end: 1000, text: "This line is definitely far too fast to read in one second" }],
      "en",
    );
    assert.ok(enFast.some((w) => w.kind === "cps"));
    assert.ok(enFast.some((w) => w.kind === "line-length"));
  });

  it("wraps mixed RTL+LTR segments with Unicode BiDi isolates and emits Language header", () => {
    const arMixed = isolateBidi("اضغط على Screenplay للبدء", "ar");
    assert.ok(arMixed.startsWith(RLI) && arMixed.endsWith(PDI));
    assert.ok(arMixed.includes(`${LRI}Screenplay${PDI}`));

    const enMixed = isolateBidi("Open ترقية button", "en");
    assert.ok(enMixed.includes(`${RLI}ترقية${PDI}`));

    const vtt = formatSubtitles(
      [{ start: 0, end: 3000, text: "اضغط على Screenplay للبدء" }],
      "vtt",
      { locale: "ar", dir: "rtl" },
    );
    assert.ok(vtt.startsWith("WEBVTT\nLanguage: ar\n\n"));
    assert.ok(vtt.includes(`${RLI}اضغط على ${LRI}Screenplay${PDI} للبدء${PDI}`));

    const srt = formatSubtitles(
      [{ start: 0, end: 3000, text: "اضغط على Screenplay للبدء" }],
      "srt",
      { locale: "ar", dir: "rtl" },
    );
    assert.ok(srt.includes("00:00:00,000 --> 00:00:03,000"));
    assert.ok(srt.includes(`${LRI}Screenplay${PDI}`));

    assert.strictEqual(sidecarFile("/t/demo.mp4", "vtt", "ja"), "/t/demo.ja.vtt");
    assert.strictEqual(sidecarFile("/t/demo.mp4", "srt", "ar"), "/t/demo.ar.srt");
  });
});

describe("multi-locale matrix planning & per-locale voiceover cache", () => {
  it.effect("parses --locales all and explicit lists", () =>
    Effect.gen(function* () {
      const cfg = resolveConfig({
        i18n: {
          defaultLocale: "en",
          locales: {
            en: {},
            de: { voiceover: { voice: "Anna" } },
            ja: { font: "ja.woff2" },
            ar: { dir: "rtl", subtitles: "vtt" },
          },
        },
      });
      assert.deepStrictEqual(yield* parseLocalesFlag("all", cfg), ["en", "de", "ja", "ar"]);
      assert.deepStrictEqual(yield* parseLocalesFlag("en, de, ja, en", cfg), ["en", "de", "ja"]);

      const err = yield* Effect.flip(parseLocalesFlag("all", resolveConfig()));
      assert.strictEqual(err._tag, "ConfigError");
    }),
  );

  it("plans localized outputs, directions, subtitle sidecars, and voiceover cache dirs", () => {
    const cfg = resolveConfig({
      output: { subtitles: ["vtt", "srt"] },
      i18n: {
        defaultLocale: "en",
        locales: {
          en: { voiceover: { voice: "Samantha" } },
          de: { voiceover: { voice: "Anna" }, subtitles: "vtt" },
          ja: { font: "NotoSansJP.otf" },
          ar: { dir: "rtl" },
        },
      },
    });
    const matrix = planLocaleMatrix({
      recordingDir: "/takes/demo",
      locales: ["en", "de", "ja", "ar"],
      baseConfig: cfg,
      outFile: "/out/launch.mp4",
    });

    assert.strictEqual(matrix.length, 4);
    assert.strictEqual(matrix[0].outFile, "/out/launch.en.mp4");
    assert.strictEqual(matrix[1].outFile, "/out/launch.de.mp4");
    assert.strictEqual(matrix[2].outFile, "/out/launch.ja.mp4");
    assert.strictEqual(matrix[3].outFile, "/out/launch.ar.mp4");
    assert.strictEqual(matrix[3].dir, "rtl");
    assert.strictEqual(matrix[1].voiceoverDir, "/takes/demo/voiceover/de");
    assert.deepStrictEqual(matrix[1].subtitleFiles, ["/out/launch.de.vtt"]);
    assert.strictEqual(localizedOutputFile("/out/launch.mp4", "zh_TW"), "/out/launch.zh-TW.mp4");

    // Per-locale config override preserves base voiceover fields and applies locale voice/font.
    const deCfg = applyLocaleConfig(cfg, "de");
    assert.strictEqual(deCfg.browser.locale, "de");
    assert.deepStrictEqual(deCfg.voiceover, { voice: "Anna" });
    assert.strictEqual(deCfg.output.subtitles, "vtt");

    assert.strictEqual(voiceoverCacheDir("/takes/demo"), "/takes/demo/voiceover");
    assert.strictEqual(voiceoverCacheDir("/takes/demo", "de_DE"), "/takes/demo/voiceover/de-DE");

    const kEn = clipKey({ kind: "say" }, { voice: "Samantha" }, "Hello", "en");
    const kDe = clipKey({ kind: "say" }, { voice: "Samantha" }, "Hello", "de");
    const kPlain = clipKey({ kind: "say" }, { voice: "Samantha" }, "Hello");
    assert.notStrictEqual(kEn, kDe);
    assert.notStrictEqual(kEn, kPlain);
  });
});
