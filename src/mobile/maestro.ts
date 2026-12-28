/**
 * Dependency-free Maestro `.yaml` flow parser and compiler into screenplay `defineScenario`
 * TypeScript using screenplay's mobile target and gesture APIs.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";

export type MaestroScalar = string | number | boolean | null;
export type MaestroValue = MaestroScalar | Record<string, MaestroScalar>;

export interface MaestroStep {
  readonly command: string;
  readonly arg?: MaestroValue;
}

export interface MaestroFlow {
  readonly appId?: string;
  readonly name?: string;
  readonly steps: MaestroStep[];
}

export interface MaestroCompileOptions {
  /** Override scenario name inside `defineScenario({ name })`. */
  readonly name?: string;
  /** Target platform for generated `mobile` config. Default `"ios"`. */
  readonly platform?: "ios" | "android";
  /** Include commented caption slots for storytelling. Default true. */
  readonly captionSlots?: boolean;
}

export interface MaestroImportResult {
  readonly outFile: string;
  readonly scenarioName: string;
  readonly appId?: string;
  readonly steps: number;
  readonly unsupportedCommands: string[];
  readonly code: string;
}

const stripInlineComment = (line: string): string => {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
};

const unquote = (raw: string): string => {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\\\/g, "\\");
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
};

const parseScalar = (raw: string): MaestroScalar => {
  const s = raw.trim();
  if (!s || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return unquote(s);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
};

const splitTopLevel = (raw: string, sep: string): string[] => {
  const parts: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === sep) {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts;
};

const parseInlineObject = (raw: string): Record<string, MaestroScalar> => {
  const inner = raw.trim().slice(1, -1).trim();
  const obj: Record<string, MaestroScalar> = {};
  if (!inner) return obj;
  for (const entry of splitTopLevel(inner, ",")) {
    const colon = entry.indexOf(":");
    if (colon <= 0) continue;
    const key = entry.slice(0, colon).trim();
    const val = entry.slice(colon + 1).trim();
    obj[key] = parseScalar(val);
  }
  return obj;
};

const parseKeyVal = (line: string): { key: string; value: string } | null => {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ":" && (i + 1 === line.length || /\s/.test(line[i + 1]))) {
      return { key: unquote(line.slice(0, i)), value: line.slice(i + 1).trim() };
    }
  }
  return null;
};

const indentOf = (line: string): number => {
  let i = 0;
  while (i < line.length && line[i] === " ") i++;
  return i;
};

/** Parse a Maestro YAML flow document into structured header metadata and command steps. */
export function parseMaestroYaml(yaml: string): MaestroFlow {
  const lines = yaml.split(/\r?\n/).map(stripInlineComment);
  const sepIndex = lines.findIndex((l) => l.trim() === "---");
  const headerLines = sepIndex >= 0 ? lines.slice(0, sepIndex) : [];
  const bodyLines = sepIndex >= 0 ? lines.slice(sepIndex + 1) : lines;

  let appId: string | undefined;
  let name: string | undefined;
  for (const line of headerLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const kv = parseKeyVal(trimmed);
    if (!kv) continue;
    const val = parseScalar(kv.value);
    if (kv.key === "appId" && typeof val === "string") appId = val;
    if (kv.key === "name" && typeof val === "string") name = val;
  }

  const steps: MaestroStep[] = [];
  let i = 0;
  while (i < bodyLines.length) {
    const raw = bodyLines[i];
    const trimmed = raw.trim();
    if (!trimmed) {
      i++;
      continue;
    }
    if (!trimmed.startsWith("-")) {
      i++;
      continue;
    }
    const baseIndent = indentOf(raw);
    const afterDash = trimmed.slice(1).trim();
    const kv = parseKeyVal(afterDash);
    if (!kv) {
      // Bare command like `- scroll`, `- back`, `- hideKeyboard`, `- launchApp`.
      const cmd = unquote(afterDash);
      if (cmd) steps.push({ command: cmd });
      i++;
      continue;
    }
    if (kv.value) {
      const val =
        kv.value.startsWith("{") && kv.value.endsWith("}")
          ? parseInlineObject(kv.value)
          : parseScalar(kv.value);
      steps.push({ command: kv.key, arg: val });
      i++;
      continue;
    }
    // Nested mapping block under `- command:`
    const obj: Record<string, MaestroScalar> = {};
    i++;
    while (i < bodyLines.length) {
      const next = bodyLines[i];
      const nextTrimmed = next.trim();
      if (!nextTrimmed) {
        i++;
        continue;
      }
      if (indentOf(next) <= baseIndent) break;
      const nestedKv = parseKeyVal(nextTrimmed);
      if (nestedKv) obj[nestedKv.key] = parseScalar(nestedKv.value);
      i++;
    }
    steps.push({ command: kv.key, arg: Object.keys(obj).length ? obj : undefined });
  }

  return {
    ...(appId ? { appId } : {}),
    ...(name ? { name } : {}),
    steps,
  };
}

const jsString = (s: string): string => JSON.stringify(s);

const isObj = (v: MaestroValue | undefined): v is Record<string, MaestroScalar> =>
  typeof v === "object" && v !== null;

/** Convert a Maestro percentage/pixel coordinate string like `"50%,80%"` into `{ x, y }`. */
const parsePointLiteral = (raw: string): string | null => {
  const parts = raw.split(",").map((p) => p.trim());
  if (parts.length !== 2) return null;
  const toExpr = (p: string) =>
    p.endsWith("%") ? jsString(p) : /^-?\d+(?:\.\d+)?$/.test(p) ? p : jsString(p);
  return `{ x: ${toExpr(parts[0])}, y: ${toExpr(parts[1])} }`;
};

const formatTarget = (arg: MaestroValue | undefined): string => {
  if (typeof arg === "string") return `{ text: ${jsString(arg)} }`;
  if (isObj(arg)) {
    if (typeof arg.point === "string") {
      const pt = parsePointLiteral(arg.point);
      if (pt) return pt;
    }
    if (typeof arg.id === "string") return `{ id: ${jsString(arg.id)} }`;
    if (typeof arg.text === "string") return `{ text: ${jsString(arg.text)} }`;
  }
  return `{ x: "50%", y: "50%" }`;
};

const directionOf = (dir: MaestroScalar | undefined): "up" | "down" | "left" | "right" => {
  const lower = String(dir ?? "up").toLowerCase();
  if (lower === "down") return "down";
  if (lower === "left") return "left";
  if (lower === "right") return "right";
  return "up";
};

/** Compile a parsed {@link MaestroFlow} into idiomatic `defineScenario` TypeScript code. */
export function compileMaestroToScenario(
  flow: MaestroFlow,
  opts: MaestroCompileOptions = {},
): { code: string; scenarioName: string; unsupportedCommands: string[] } {
  const scenarioName = opts.name ?? flow.name ?? flow.appId ?? "mobile-flow";
  const platform = opts.platform ?? "ios";
  const captionSlots = opts.captionSlots ?? true;
  const unsupported: string[] = [];
  const bodyLines: string[] = [];

  let started = false;
  const ensureStarted = () => {
    if (!started) {
      started = true;
      bodyLines.push("    await s.startRecording();");
      if (captionSlots) bodyLines.push(`    // await s.caption("Intro caption");`);
    }
  };

  for (const step of flow.steps) {
    switch (step.command) {
      case "launchApp": {
        const appRef =
          typeof step.arg === "string"
            ? step.arg
            : isObj(step.arg) && typeof step.arg.appId === "string"
              ? step.arg.appId
              : flow.appId;
        bodyLines.push(`    // Launch app: ${appRef ?? "(default)"}`);
        if (flow.appId) {
          bodyLines.push(`    // Managed via config.mobile.bundleId = ${jsString(flow.appId)}`);
        }
        ensureStarted();
        break;
      }
      case "tapOn": {
        ensureStarted();
        const target = formatTarget(step.arg);
        bodyLines.push(`    await s.tap(${target});`);
        break;
      }
      case "longPressOn": {
        ensureStarted();
        const target = formatTarget(step.arg);
        const duration =
          isObj(step.arg) && typeof step.arg.duration === "number" ? step.arg.duration : undefined;
        bodyLines.push(
          duration !== undefined
            ? `    await s.longPress(${target}, { duration: ${duration} });`
            : `    await s.longPress(${target});`,
        );
        break;
      }
      case "inputText": {
        ensureStarted();
        const text = typeof step.arg === "string" ? step.arg : String(step.arg ?? "");
        bodyLines.push(`    await s.type(${jsString(text)});`);
        break;
      }
      case "scroll": {
        ensureStarted();
        bodyLines.push(`    await s.swipe({ x: "50%", y: "75%" }, { x: "50%", y: "25%" });`);
        break;
      }
      case "swipe": {
        ensureStarted();
        if (
          isObj(step.arg) &&
          typeof step.arg.start === "string" &&
          typeof step.arg.end === "string"
        ) {
          const from = parsePointLiteral(step.arg.start) ?? `{ x: "50%", y: "70%" }`;
          const to = parsePointLiteral(step.arg.end) ?? `{ x: "50%", y: "30%" }`;
          const dur =
            typeof step.arg.duration === "number" ? `, { duration: ${step.arg.duration} }` : "";
          bodyLines.push(`    await s.swipe(${from}, ${to}${dur});`);
        } else {
          const dir = directionOf(isObj(step.arg) ? step.arg.direction : step.arg);
          const dur =
            isObj(step.arg) && typeof step.arg.duration === "number"
              ? `, { duration: ${step.arg.duration} }`
              : "";
          bodyLines.push(`    await s.fling(${jsString(dir)}${dur});`);
        }
        break;
      }
      case "assertVisible": {
        ensureStarted();
        const target = formatTarget(step.arg);
        bodyLines.push(`    await s.waitFor(${target});`);
        break;
      }
      case "back": {
        ensureStarted();
        bodyLines.push(`    await s.press("Escape"); // Android back / iOS edge swipe`);
        break;
      }
      case "hideKeyboard": {
        ensureStarted();
        bodyLines.push(`    await s.press("Escape"); // Hide soft keyboard`);
        break;
      }
      case "waitForAnimationToEnd": {
        ensureStarted();
        const ms =
          isObj(step.arg) && typeof step.arg.timeout === "number"
            ? Math.min(step.arg.timeout, 1500)
            : 600;
        bodyLines.push(`    await s.wait(${ms});`);
        break;
      }
      default: {
        unsupported.push(step.command);
        bodyLines.push(`    // Unsupported Maestro step: ${step.command}`);
        break;
      }
    }
  }

  ensureStarted();
  bodyLines.push("    await s.wait(600);");

  const mobileCfgLines = [
    `      platform: ${jsString(platform)},`,
    ...(flow.appId ? [`      bundleId: ${jsString(flow.appId)},`] : []),
    platform === "ios" ? `      cleanStatusBar: true,` : `      demoMode: true,`,
  ];

  const code = [
    `import { defineScenario, viewports } from "screenplay-video";`,
    ``,
    `export default defineScenario({`,
    `  config: {`,
    `    name: ${jsString(scenarioName)},`,
    `    viewport: viewports.phone,`,
    `    mobile: {`,
    ...mobileCfgLines,
    `    },`,
    `  },`,
    `  async run(s) {`,
    ...bodyLines,
    `  },`,
    `});`,
    ``,
  ].join("\n");

  return { code, scenarioName, unsupportedCommands: unsupported };
}

/** Read a Maestro `.yaml` flow from disk and write a screenplay scenario `.ts` file. */
export function importMaestroFile(
  yamlPath: string,
  outFile: string,
  opts: MaestroCompileOptions = {},
): MaestroImportResult {
  const absIn = resolve(yamlPath);
  const absOut = resolve(outFile);
  const yaml = readFileSync(absIn, "utf8");
  const flow = parseMaestroYaml(yaml);
  const fallbackName = basename(absIn, extname(absIn));
  const compiled = compileMaestroToScenario(flow, {
    ...opts,
    name: opts.name ?? flow.name ?? fallbackName,
  });
  mkdirSync(dirname(absOut), { recursive: true });
  writeFileSync(absOut, compiled.code, "utf8");
  return {
    outFile: absOut,
    scenarioName: compiled.scenarioName,
    ...(flow.appId ? { appId: flow.appId } : {}),
    steps: flow.steps.length,
    unsupportedCommands: compiled.unsupportedCommands,
    code: compiled.code,
  };
}
