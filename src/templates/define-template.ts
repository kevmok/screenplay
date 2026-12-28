/**
 * Data-bound templates for screenplay v0.8.
 *
 * A template pairs an Effect `Schema` for typed row parameters with capture-time and render-time
 * bindings for scenario setup, captions, callouts, title cards, corner logo, brand kit, theme,
 * voiceover lines, locale, and pre-rasterized plugin overlays.
 */
import { createHash } from "node:crypto";
import { Schema } from "effect";
import type { OverlayLayerSpec } from "../plugins/abi.js";
import { canonicalJson } from "../plugins/abi.js";
import type { Session } from "../runner/session.js";
import type {
  Edit,
  LogoConfig,
  NamedElement,
  PageBox,
  ThemeConfig,
  TitleCard,
  UserScenarioConfig,
  VoiceoverConfig,
} from "../types.js";

/** A caption bound from template row data at render time. */
export interface TemplateCaption {
  readonly text: string;
  readonly at?: number;
  readonly until?: number;
  readonly hold?: number;
  /** Optional 1-based caption index to replace/update instead of adding a new caption. */
  readonly editIndex?: number;
}

/** A callout bound from template row data at render time. */
export interface TemplateCallout {
  readonly text: string;
  readonly target?: NamedElement | PageBox;
  readonly at?: number;
  readonly until?: number;
  readonly hold?: number;
  readonly style?: "arrow" | "box";
  readonly side?: "top" | "bottom" | "left" | "right";
}

/** A voiceover line bound from template row data at render time. */
export interface TemplateVoiceoverLine {
  readonly text: string;
  readonly at?: number;
  readonly hold?: number;
}

/** Declarative per-row render bindings returned from a template's `render()` callback. */
export interface TemplateRenderSpec {
  readonly config?: UserScenarioConfig;
  readonly captions?: ReadonlyArray<TemplateCaption>;
  readonly callouts?: ReadonlyArray<TemplateCallout>;
  readonly cards?: {
    readonly intro?: TitleCard | false;
    readonly outro?: TitleCard | false;
  };
  readonly logo?: string | LogoConfig;
  readonly brand?: string;
  readonly theme?: ThemeConfig;
  readonly voiceover?: boolean | VoiceoverConfig | ReadonlyArray<TemplateVoiceoverLine>;
  readonly locale?: string;
  readonly preset?: string;
  readonly format?: string;
  readonly outFile?: string;
  readonly edits?: ReadonlyArray<Edit>;
  readonly overlays?: ReadonlyArray<OverlayLayerSpec>;
  readonly plugins?: ReadonlyArray<string>;
}

/** Context passed to a template's `render()` function for each validated row. */
export interface TemplateRenderContext {
  readonly index: number;
  readonly outDir: string;
  readonly takeDir?: string;
}

/** Definition input passed to `defineTemplate(...)`. */
export interface TemplateDefinition<P> {
  readonly name: string;
  /** Template semantic version included in batch cache keys. Default `"1.0.0"`. */
  readonly version?: string;
  /** Effect Schema validating every input row before any capture or render starts. */
  readonly params: Schema.Decoder<P>;
  /** Base scenario config or per-row config factory. */
  readonly config: UserScenarioConfig | ((params: P, index: number) => UserScenarioConfig);
  /** Optional capture function executed once per unique `captureKey`. */
  readonly capture?: (s: Session, params: P) => Promise<void>;
  /**
   * Optional explicit function returning the capture-affecting key for a row.
   * Rows that return an equal canonical JSON value share a single base take.
   */
  readonly captureKey?: (params: P) => unknown;
  /**
   * Optional shorthand listing which parameter keys affect capture.
   * Ignored when `captureKey` is provided.
   */
  readonly captureParams?: ReadonlyArray<keyof P & string>;
  /**
   * Optional render-time binding function turning typed row params into overlays, captions,
   * callouts, cards, logo, brand, theme, voiceover lines, locale, and config overrides.
   */
  readonly render?: (
    params: P,
    ctx: TemplateRenderContext,
  ) => TemplateRenderSpec | UserScenarioConfig;
}

/** A finalized screenplay data-bound template created by `defineTemplate()`. */
export interface Template<P = unknown> {
  readonly __brand: "screenplay-template";
  readonly name: string;
  readonly version: string;
  readonly params: Schema.Decoder<P>;
  readonly config: UserScenarioConfig | ((params: P, index: number) => UserScenarioConfig);
  readonly capture?: (s: Session, params: P) => Promise<void>;
  readonly captureKey?: (params: P) => unknown;
  readonly captureParams?: ReadonlyArray<keyof P & string>;
  readonly render?: (
    params: P,
    ctx: TemplateRenderContext,
  ) => TemplateRenderSpec | UserScenarioConfig;
}

/** Define a type-safe, data-bound screenplay template. */
export function defineTemplate<P>(def: TemplateDefinition<P>): Template<P> {
  if (!def.name || typeof def.name !== "string") {
    throw new Error("defineTemplate() requires a non-empty `name`.");
  }
  if (!def.params) {
    throw new Error(`defineTemplate("${def.name}") requires an Effect Schema in \`params\`.`);
  }
  return {
    __brand: "screenplay-template",
    name: def.name,
    version: def.version ?? "1.0.0",
    params: def.params,
    config: def.config,
    ...(def.capture ? { capture: def.capture } : {}),
    ...(def.captureKey ? { captureKey: def.captureKey } : {}),
    ...(def.captureParams ? { captureParams: [...def.captureParams] } : {}),
    ...(def.render ? { render: def.render } : {}),
  };
}

/** Check whether an unknown value is a screenplay template object. */
export function isTemplate(value: unknown): value is Template<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __brand?: unknown }).__brand === "screenplay-template" &&
    typeof (value as { name?: unknown }).name === "string" &&
    "params" in value
  );
}

/** Extract only the fields of a scenario config that affect capture output. */
export function captureConfigFor(cfg: UserScenarioConfig): Record<string, unknown> {
  const browser = cfg.browser ? { ...cfg.browser } : undefined;
  if (browser && "locale" in browser) {
    delete browser.locale;
  }
  return {
    viewport: cfg.viewport,
    browser: browser && Object.keys(browser).length ? browser : undefined,
    app: cfg.app,
    mobile: cfg.mobile,
    clean: cfg.clean,
    network: cfg.network,
    capture: cfg.capture,
    terminal: cfg.terminal,
  };
}

/** Resolve the base scenario config for a single validated row. */
export function templateConfigForRow<P>(
  template: Template<P>,
  params: P,
  index: number,
): UserScenarioConfig {
  return typeof template.config === "function" ? template.config(params, index) : template.config;
}

/**
 * Compute the deterministic capture-affecting key for a row.
 * Rows sharing this key record once (or reuse the same take) and fan out render variants.
 */
export function captureKeyForRow<P>(template: Template<P>, params: P, index: number): string {
  const baseCfg = templateConfigForRow(template, params, index);
  let rowKey: unknown;
  if (template.captureKey) {
    rowKey = template.captureKey(params);
  } else if (template.captureParams && params && typeof params === "object") {
    const picked: Record<string, unknown> = {};
    for (const field of template.captureParams) {
      picked[field] = (params as Record<string, unknown>)[field];
    }
    rowKey = picked;
  } else if (template.capture) {
    rowKey = params;
  } else {
    rowKey = "shared";
  }
  const payload = canonicalJson({
    template: template.name,
    captureConfig: captureConfigFor(baseCfg),
    rowKey,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

const SPEC_ONLY_KEYS = new Set([
  "config",
  "captions",
  "callouts",
  "outFile",
  "overlays",
  "preset",
  "format",
  "logo",
  "locale",
]);

function isRenderSpec(value: TemplateRenderSpec | UserScenarioConfig): value is TemplateRenderSpec {
  if (!value || typeof value !== "object") return false;
  for (const key of Object.keys(value)) {
    if (SPEC_ONLY_KEYS.has(key)) return true;
  }
  if ("voiceover" in value && Array.isArray((value as { voiceover?: unknown }).voiceover)) {
    return true;
  }
  return false;
}

/** Normalize a template's `render()` return value into a `TemplateRenderSpec`. */
export function normalizeRenderSpec(
  value: TemplateRenderSpec | UserScenarioConfig | undefined,
): TemplateRenderSpec {
  if (!value) return {};
  if (isRenderSpec(value)) return value;
  return { config: value };
}

export interface AppliedTemplateRender {
  readonly config: UserScenarioConfig;
  readonly locale?: string;
  readonly preset?: string;
  readonly format?: string;
  readonly outFile?: string;
  readonly overlays: ReadonlyArray<OverlayLayerSpec>;
  readonly plugins: ReadonlyArray<string>;
}

/** Apply a `TemplateRenderSpec` onto a base config without mutating either object. */
export function applyTemplateRenderSpec(
  baseConfig: UserScenarioConfig,
  spec: TemplateRenderSpec,
): AppliedTemplateRender {
  const extra = spec.config ?? {};
  const edits: Edit[] = [
    ...(baseConfig.edits ?? []),
    ...(extra.edits ?? []),
    ...(spec.edits ?? []),
  ];

  for (const cap of spec.captions ?? []) {
    if (cap.editIndex !== undefined) {
      edits.push({
        caption: cap.editIndex,
        text: cap.text,
        ...(cap.at !== undefined ? { at: cap.at } : {}),
        ...(cap.until !== undefined ? { until: cap.until } : {}),
        ...(cap.hold !== undefined ? { hold: cap.hold } : {}),
      });
    } else {
      edits.push({
        caption: cap.text,
        at: cap.at ?? 0,
        ...(cap.until !== undefined ? { until: cap.until } : {}),
        ...(cap.hold !== undefined ? { hold: cap.hold } : {}),
      });
    }
  }

  for (const co of spec.callouts ?? []) {
    edits.push({
      callout: co.target ?? { x: 40, y: 40, width: 120, height: 60 },
      text: co.text,
      at: co.at ?? 0,
      ...(co.until !== undefined ? { until: co.until } : {}),
      ...(co.hold !== undefined ? { hold: co.hold } : {}),
      ...(co.style ? { style: co.style } : {}),
      ...(co.side ? { side: co.side } : {}),
    });
  }

  let voiceover: UserScenarioConfig["voiceover"] = extra.voiceover ?? baseConfig.voiceover;
  if (Array.isArray(spec.voiceover)) {
    voiceover = voiceover && typeof voiceover === "object" ? voiceover : {};
    for (const line of spec.voiceover) {
      edits.push({
        caption: line.text,
        at: line.at ?? 0,
        ...(line.hold !== undefined ? { hold: line.hold } : {}),
      });
    }
  } else if (spec.voiceover !== undefined) {
    voiceover = spec.voiceover as boolean | VoiceoverConfig;
  }

  const cards =
    spec.cards || extra.cards || baseConfig.cards
      ? {
          ...baseConfig.cards,
          ...extra.cards,
          ...(spec.cards
            ? {
                ...(spec.cards.intro !== undefined ? { intro: spec.cards.intro } : {}),
                ...(spec.cards.outro !== undefined ? { outro: spec.cards.outro } : {}),
              }
            : {}),
        }
      : undefined;

  const frame =
    spec.logo !== undefined || extra.frame || baseConfig.frame
      ? {
          ...baseConfig.frame,
          ...extra.frame,
          ...(spec.logo !== undefined ? { logo: spec.logo } : {}),
        }
      : undefined;

  const theme =
    spec.theme || extra.theme || baseConfig.theme
      ? { ...baseConfig.theme, ...extra.theme, ...spec.theme }
      : undefined;

  const plugins = [
    ...new Set([...(baseConfig.plugins ?? []), ...(extra.plugins ?? []), ...(spec.plugins ?? [])]),
  ];

  const merged: UserScenarioConfig = {
    ...baseConfig,
    ...extra,
    ...(frame ? { frame } : {}),
    ...(theme ? { theme } : {}),
    ...(cards ? { cards } : {}),
    ...(edits.length ? { edits } : {}),
    ...(spec.brand !== undefined ? { brand: spec.brand } : {}),
    ...(voiceover !== undefined ? { voiceover } : {}),
    ...(plugins.length ? { plugins } : {}),
  };

  return {
    config: merged,
    ...(spec.locale ? { locale: spec.locale } : {}),
    ...(spec.preset ? { preset: spec.preset } : {}),
    ...(spec.format ? { format: spec.format } : {}),
    ...(spec.outFile ? { outFile: spec.outFile } : {}),
    overlays: spec.overlays ?? [],
    plugins,
  };
}
