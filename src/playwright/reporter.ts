/**
 * Playwright test reporter for `withScreenplay` takes.
 *
 * Collects recorded takes from Playwright test attachments (`screenplay-take`) and the in-process
 * bridge registry, optionally renders configured presets/MP4/GIF outputs on suite end when
 * `SCREENPLAY_RECORD=1`, and writes summary JSON + PR-comment-ready Markdown reports.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Option, Schema } from "effect";
import { renderRecording } from "../compositor/render.js";
import type { OutputSpec, PresetName } from "../types.js";
import {
  clearRecordedTakes,
  getRecordedTakes,
  isScreenplayRecordEnabled,
  SCREENPLAY_TAKE_ATTACHMENT,
  SCREENPLAY_TAKE_CONTENT_TYPE,
  type BridgeTakeRecord,
} from "./bridge.js";

// ---------------------------------------------------------------------------
// Structural Playwright reporter types (keeps @playwright/test optional)
// ---------------------------------------------------------------------------

export interface PlaywrightAttachment {
  name: string;
  contentType: string;
  body?: Buffer;
}

export interface PlaywrightTestCase {
  title: string;
  titlePath(): string[];
}

export interface PlaywrightTestResult {
  status: string;
  duration: number;
  attachments: PlaywrightAttachment[];
}

export interface PlaywrightFullResult {
  status: string;
}

// ---------------------------------------------------------------------------
// Summary schemas
// ---------------------------------------------------------------------------

const TakeAttachmentSchema = Schema.Struct({
  name: Schema.String,
  title: Schema.optional(Schema.String),
  outDir: Schema.String,
  manifestPath: Schema.String,
  durationMs: Schema.Finite,
  frames: Schema.Finite,
  createdAt: Schema.String,
});
const decodeTakeAttachment = Schema.decodeUnknownOption(TakeAttachmentSchema);

export interface ReporterTakeSummary {
  name: string;
  title: string;
  status: string;
  outDir: string;
  manifestPath: string;
  durationMs: number;
  frames: number;
  renderedFiles: string[];
  warnings: string[];
}

export interface ScreenplaySummaryReport {
  generatedAt: string;
  suiteStatus: string;
  rendered: boolean;
  totalTakes: number;
  takes: ReporterTakeSummary[];
}

export interface ScreenplayReporterOptions {
  /** Base output directory for summaries (and fallback). Default `"recordings"`. */
  outDir?: string;
  /** Directory to write `screenplay-summary.json` and `screenplay-summary.md`. Default `outDir`. */
  summaryDir?: string;
  /** Render configured presets/outputs on `onEnd`. Default follows `SCREENPLAY_RECORD=1`. */
  render?: boolean;
  /** Presets to render per take when rendering is enabled (e.g. `["github", "readme"]`). */
  presets?: ReadonlyArray<PresetName>;
  /** Custom output specs passed to `renderRecording`. */
  outputs?: ReadonlyArray<OutputSpec>;
  /** Write `screenplay-summary.json` and `screenplay-summary.md`. Default true. */
  writeSummary?: boolean;
  /** Logger callback. */
  log?: (msg: string) => void;
}

// ---------------------------------------------------------------------------
// Pure summary builders
// ---------------------------------------------------------------------------

function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Build a structured JSON summary from collected takes. */
export function buildSummaryReport(
  takes: ReadonlyArray<ReporterTakeSummary>,
  opts: { suiteStatus?: string; rendered?: boolean; generatedAt?: string } = {},
): ScreenplaySummaryReport {
  return {
    generatedAt: opts.generatedAt ?? new Date().toISOString(),
    suiteStatus: opts.suiteStatus ?? "passed",
    rendered: opts.rendered ?? false,
    totalTakes: takes.length,
    takes: [...takes],
  };
}

/** Format a {@link ScreenplaySummaryReport} as a PR-comment-ready Markdown snippet. */
export function formatSummaryMarkdown(summary: ScreenplaySummaryReport): string {
  if (!summary.takes.length) {
    return "### Screenplay Demos\n\nNo `@demo` takes recorded in this run.\n";
  }

  const lines: string[] = [
    "### Screenplay Demos",
    "",
    "| Test | Status | Duration | Frames | Outputs |",
    "| --- | --- | ---: | ---: | --- |",
  ];

  for (const t of summary.takes) {
    const outputs = t.renderedFiles.length
      ? t.renderedFiles.map((f) => `\`${f}\``).join(", ")
      : `\`${t.manifestPath}\``;
    const safeTitle = t.title.replace(/\|/g, "\\|");
    lines.push(
      `| ${safeTitle} | ${t.status} | ${formatDuration(t.durationMs)} | ${t.frames} | ${outputs} |`,
    );
  }

  const warnings = summary.takes.flatMap((t) => t.warnings.map((w) => `- **${t.name}**: ${w}`));
  if (warnings.length) {
    lines.push("", "#### Warnings", "", ...warnings);
  }

  lines.push("");
  return lines.join("\n");
}

function decodeAttachment(att: PlaywrightAttachment): BridgeTakeRecord | undefined {
  if (att.name !== SCREENPLAY_TAKE_ATTACHMENT && att.contentType !== SCREENPLAY_TAKE_CONTENT_TYPE) {
    return undefined;
  }
  if (!att.body) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(att.body.toString("utf8")) as unknown;
  } catch {
    // Ignore malformed attachment payloads so reporting continues for other takes.
    return undefined;
  }
  const decoded = decodeTakeAttachment(parsed);
  return Option.isSome(decoded) ? decoded.value : undefined;
}

// ---------------------------------------------------------------------------
// Playwright Reporter class
// ---------------------------------------------------------------------------

/** Lightweight Playwright reporter collecting `@demo` takes and rendering summaries on suite end. */
export class ScreenplayReporter {
  private readonly opts: ScreenplayReporterOptions;
  private readonly collected = new Map<string, ReporterTakeSummary>();
  private readonly log: (msg: string) => void;

  constructor(options: ScreenplayReporterOptions = {}) {
    this.opts = options;
    this.log = options.log ?? (() => {});
  }

  onBegin(): void {
    this.collected.clear();
    clearRecordedTakes();
  }

  onTestEnd(test: PlaywrightTestCase, result: PlaywrightTestResult): void {
    const title = test.titlePath().filter(Boolean).join(" › ") || test.title;
    for (const att of result.attachments) {
      const take = decodeAttachment(att);
      if (!take) continue;
      this.collected.set(take.outDir, {
        name: take.name,
        title: take.title ?? title,
        status: result.status,
        outDir: take.outDir,
        manifestPath: take.manifestPath,
        durationMs: take.durationMs,
        frames: take.frames,
        renderedFiles: [],
        warnings: [],
      });
    }
  }

  async onEnd(result: PlaywrightFullResult): Promise<ScreenplaySummaryReport> {
    // Merge any takes registered directly in-process (e.g. without explicit TestInfo attachment).
    for (const take of getRecordedTakes()) {
      if (this.collected.has(take.outDir)) continue;
      this.collected.set(take.outDir, {
        name: take.name,
        title: take.title ?? take.name,
        status: result.status,
        outDir: take.outDir,
        manifestPath: take.manifestPath,
        durationMs: take.durationMs,
        frames: take.frames,
        renderedFiles: [],
        warnings: [],
      });
    }

    const takes = [...this.collected.values()];
    const shouldRender = this.opts.render ?? isScreenplayRecordEnabled();
    const outputs: OutputSpec[] = [
      ...(this.opts.outputs ?? []),
      ...(this.opts.presets ?? []).map((preset) => ({ preset })),
    ];

    if (shouldRender && takes.length) {
      for (const take of takes) {
        try {
          const rendered = await renderRecording({
            recordingDir: take.outDir,
            outputs: outputs.length ? outputs : undefined,
            log: this.log,
          });
          take.renderedFiles = rendered.outputs.map((o) => o.file);
          take.warnings.push(...rendered.warnings);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          take.warnings.push(`Render failed: ${message}`);
          this.log(`ScreenplayReporter render failed for ${take.outDir}: ${message}`);
        }
      }
    }

    const summary = buildSummaryReport(takes, {
      suiteStatus: result.status,
      rendered: shouldRender && takes.length > 0,
    });

    if (this.opts.writeSummary !== false) {
      const summaryDir = resolve(this.opts.summaryDir ?? this.opts.outDir ?? "recordings");
      mkdirSync(summaryDir, { recursive: true });
      writeFileSync(
        join(summaryDir, "screenplay-summary.json"),
        JSON.stringify(summary, null, 2),
        "utf8",
      );
      writeFileSync(
        join(summaryDir, "screenplay-summary.md"),
        formatSummaryMarkdown(summary),
        "utf8",
      );
    }

    return summary;
  }
}

/** Factory helper for Playwright `reporter` configuration. */
export function createScreenplayReporter(
  options: ScreenplayReporterOptions = {},
): ScreenplayReporter {
  return new ScreenplayReporter(options);
}

export default ScreenplayReporter;
