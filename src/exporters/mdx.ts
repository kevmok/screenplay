/**
 * Annotated Markdown (`guide.md`) and MDX (`guide.mdx`) step guide exporter.
 *
 * Writes YAML frontmatter, numbered action prose, and redacted step screenshots with numbered
 * click rings and callout badges drawn on Skia canvas after `redactStill`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Effect } from "effect";
import { RenderError } from "../errors.js";
import type { UserScenarioConfig } from "../types.js";
import {
  compileSteps,
  renderStepImage,
  type CompiledTour,
  type ImageEncoding,
  type TourStep,
} from "./steps-ir.js";

export type GuideFormat = "md" | "mdx";

export interface MdxExportOptions {
  recordingDir: string;
  /** Output file path (default `<recordingDir>/guide.mdx` or `guide.md`). */
  outFile?: string;
  /** `"mdx"` (default) or `"md"`. */
  format?: GuideFormat;
  /** MDX component wrapper style: `"steps"` emits `<Steps><Step title="...">`, `"plain"` emits Markdown headings. */
  mdxStyle?: "steps" | "plain";
  /** Directory relative to the guide file for saved step images (default `"images"`). */
  imagesSubdir?: string;
  /** Image encoding (default `"webp"`). */
  encoding?: ImageEncoding;
  /** Image quality 0-100 (default 86). */
  quality?: number;
  /** Draw numbered click rings and callout badges on step images (default true). */
  annotate?: boolean;
  /** Override guide title. */
  title?: string;
  config?: UserScenarioConfig;
  resetLook?: boolean;
  log?: (msg: string) => void;
}

export interface MdxExportResult {
  file: string;
  format: GuideFormat;
  imagesDir: string;
  images: string[];
  steps: number;
  chapters: number;
  bytes: number;
}

function escapeYaml(value: string): string {
  return JSON.stringify(value);
}

function escapeMdxAttr(value: string): string {
  return JSON.stringify(value);
}

function escapeAlt(value: string): string {
  return value.replace(/\[/g, "\\[").replace(/\]/g, "\\]").replace(/\r?\n/g, " ").trim();
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function stepImageFileName(index: number, total: number, ext: string): string {
  const width = Math.max(2, String(total).length);
  return `step-${String(index).padStart(width, "0")}.${ext}`;
}

function proseForStep(step: TourStep): string {
  if (step.caption?.trim()) return step.caption.trim();
  if (step.target) {
    const name = step.target.name.trim();
    const ref = name ? `**${name}** (${step.target.role})` : `the ${step.target.role}`;
    if (step.action === "right-click") return `Right-click ${ref}.`;
    if (step.action === "dblclick") return `Double-click ${ref}.`;
    if (step.action === "move") return `Hover over ${ref}.`;
    return `Click ${ref}.`;
  }
  if (step.action === "type" && step.detail) return `Enter ${step.detail}.`;
  if (step.action === "press" && step.detail) return `Press \`${step.detail}\`.`;
  if (step.action === "goto" && step.detail) return `Open \`${step.detail}\`.`;
  return `${step.title}.`;
}

function buildFrontmatter(tour: CompiledTour): string {
  const lines = [
    "---",
    `title: ${escapeYaml(tour.title)}`,
    `duration: ${escapeYaml(formatDuration(tour.durationMs))}`,
    `durationMs: ${tour.durationMs}`,
    `steps: ${tour.steps.length}`,
  ];
  if (tour.chapters.length) {
    lines.push("chapters:");
    for (const ch of tour.chapters) {
      lines.push(`  - ${escapeYaml(ch.name)}`);
    }
  }
  lines.push("---");
  return lines.join("\n");
}

function renderMarkdownBody(
  tour: CompiledTour,
  imagePaths: string[],
  useMdxSteps: boolean,
): string {
  const parts: string[] = [buildFrontmatter(tour), "", `# ${tour.title}`, ""];
  let currentChapter: number | undefined;

  if (useMdxSteps) {
    parts.push("<Steps>");
  }

  for (let i = 0; i < tour.steps.length; i++) {
    const step = tour.steps[i].step;
    const imgRel = imagePaths[i];
    const alt = escapeAlt(step.alt);
    const prose = proseForStep(step);
    const callout = step.callout?.trim();

    if (useMdxSteps) {
      if (step.chapter && step.chapter.index !== currentChapter) {
        currentChapter = step.chapter.index;
        parts.push("", `  {/* Chapter ${step.chapter.index}: ${step.chapter.name} */}`);
      }
      parts.push(`  <Step title=${escapeMdxAttr(step.title)}>`);
      parts.push(`    ${prose}`);
      if (callout && callout !== prose) {
        parts.push("", `    > **Tip:** ${callout}`);
      }
      parts.push("", `    ![${alt}](${imgRel})`);
      parts.push("  </Step>");
    } else {
      if (step.chapter && step.chapter.index !== currentChapter) {
        currentChapter = step.chapter.index;
        parts.push(`## ${step.chapter.name}`, "");
      }
      parts.push(`${step.chapter ? "###" : "##"} ${step.index}. ${step.title}`, "");
      parts.push(prose, "");
      if (callout && callout !== prose) {
        parts.push(`> **Tip:** ${callout}`, "");
      }
      parts.push(`![${alt}](${imgRel})`, "");
    }
  }

  if (useMdxSteps) {
    parts.push("</Steps>", "");
  }

  return `${parts.join("\n").trimEnd()}\n`;
}

/** Export a recorded take as an annotated Markdown (`guide.md`) or MDX (`guide.mdx`) guide. */
export const exportGuide = Effect.fn("exporters.exportGuide")(function* (
  opts: MdxExportOptions,
): Effect.fn.Return<MdxExportResult, RenderError> {
  const log = opts.log ?? (() => {});
  const format: GuideFormat =
    opts.format ?? (opts.outFile && extname(opts.outFile).toLowerCase() === ".md" ? "md" : "mdx");
  const tour = yield* compileSteps({
    recordingDir: opts.recordingDir,
    config: opts.config,
    resetLook: opts.resetLook,
    title: opts.title,
  });

  const file = resolve(opts.outFile ?? join(tour.recordingDir, `guide.${format}`));
  const outDir = dirname(file);
  const subdir = opts.imagesSubdir ?? "images";
  const imagesDir = join(outDir, subdir);
  mkdirSync(imagesDir, { recursive: true });

  const encoding: ImageEncoding = opts.encoding ?? "webp";
  const quality = opts.quality ?? 86;
  const annotate = opts.annotate !== false;
  const accent =
    tour.config.theme.accent ??
    (tour.config.callouts ? tour.config.callouts.color : undefined) ??
    "#ffb020";
  const images: string[] = [];
  const imageRelPaths: string[] = [];
  const total = tour.steps.length;

  for (const compiled of tour.steps) {
    const rendered = yield* renderStepImage(compiled, tour.viewport, {
      encoding,
      quality,
      annotate,
      accentColor: accent,
      labelSurface: tour.config.theme.surface,
      labelText: tour.config.theme.text,
    });
    const fileName = stepImageFileName(compiled.step.index, total, rendered.ext);
    const absPath = join(imagesDir, fileName);
    writeFileSync(absPath, rendered.buffer);
    images.push(absPath);
    imageRelPaths.push(`./${subdir}/${fileName}`);
  }

  const useMdxSteps = format === "mdx" && opts.mdxStyle !== "plain";
  const content = renderMarkdownBody(tour, imageRelPaths, useMdxSteps);
  writeFileSync(file, content, "utf8");
  const bytes = Buffer.byteLength(content, "utf8");
  log(
    `Wrote annotated ${format.toUpperCase()} guide (${total} step${total === 1 ? "" : "s"}, ${images.length} image${images.length === 1 ? "" : "s"}) -> ${file}`,
  );

  return {
    file,
    format,
    imagesDir,
    images,
    steps: total,
    chapters: tour.chapters.length,
    bytes,
  };
});

/** Convenience wrapper for Markdown output. */
export const exportMarkdown = (opts: Omit<MdxExportOptions, "format">) =>
  exportGuide({ ...opts, format: "md" });

/** Convenience wrapper for MDX output. */
export const exportMdx = (opts: Omit<MdxExportOptions, "format">) =>
  exportGuide({ ...opts, format: "mdx" });

export { basename };
