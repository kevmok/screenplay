import { Schema } from "effect";
import type { Page } from "playwright";
import { Rect } from "../schema/manifest.js";
import type { RecordedEvent, ScenarioConfig } from "../types.js";
import { pageSelector } from "../runner/track.js";
import { autoConfig, createScanner, scanner, scanUrl } from "./auto-pii.js";
import { detectors, type AutoPii } from "./config.js";
import { synthetic, type SubstituteRule } from "./synthetic.js";
import { StepError } from "../errors.js";

interface Settings {
  auto: Exclude<AutoPii, boolean>;
  replace: boolean;
  rules: SubstituteRule[];
  seed: string | number;
}
const decodeReport = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    count: Schema.Finite,
    replaced: Schema.optional(Schema.Boolean),
    rects: Schema.optional(Schema.mutable(Schema.Array(Rect))),
  }),
);

function observe(
  o: Settings,
  makeScanner: typeof scanner,
  defaults: typeof detectors,
  fake: typeof synthetic,
  urlHits: typeof scanUrl,
) {
  const w = window as unknown as {
    __screenplayPrivacy?: (settings: Settings) => void;
    __screenplayReport: (report: ReturnType<typeof decodeReport>) => void;
  };
  if (w.__screenplayPrivacy) {
    w.__screenplayPrivacy(o);
    return;
  }
  let detector = makeScanner(o.auto, defaults);
  const last = new WeakMap<Node, { value: string; rule?: SubstituteRule }>();
  const tracked = new Map<Node, string[]>();
  // Subframe boxes are relative to their own viewport. Hide the characters there instead.
  const inFrame = window.top !== window;
  const watched = new WeakSet<ShadowRoot>();
  const replaced = new Map<Node, string[]>();
  let previous = new Set<string>();
  const sent = new Map<string, string>();
  const counts = new Map<string, number>();
  const hit = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);
  const report = () => {
    const grouped = new Map<string, DOMRect[]>();
    for (const [node, ids] of tracked) {
      if (!node.isConnected) {
        tracked.delete(node);
        last.delete(node);
        continue;
      }
      const range = document.createRange();
      range.selectNodeContents(node);
      const boxes = Array.from(
        node instanceof Element ? node.getClientRects() : range.getClientRects(),
      );
      for (const id of ids) grouped.set(id, [...(grouped.get(id) ?? []), ...boxes]);
    }
    const current = new Set<string>();
    for (const [node, ids] of replaced) {
      if (!node.isConnected) {
        replaced.delete(node);
        continue;
      }
      for (const id of ids) current.add(id);
    }
    for (const id of new Set([
      ...counts.keys(),
      ...grouped.keys(),
      ...sent.keys(),
      ...previous,
      ...current,
    ])) {
      const rects = (grouped.get(id) ?? []).map(({ x, y, width, height }) => ({
        x,
        y,
        width,
        height,
      }));
      const stamp = JSON.stringify(rects);
      const count = counts.get(id) ?? 0;
      const mask = grouped.has(id) || sent.has(id);
      const changed = current.has(id) !== previous.has(id);
      if (count || (mask && stamp !== sent.get(id)) || changed)
        w.__screenplayReport({
          id,
          count,
          ...(mask ? { rects } : {}),
          ...(changed ? { replaced: current.has(id) } : {}),
        });
      if (grouped.has(id)) sent.set(id, stamp);
      else sent.delete(id);
    }
    previous = current;
    counts.clear();
  };
  const inspect = (node: Text | HTMLInputElement | HTMLTextAreaElement | HTMLImageElement) => {
    const el = node instanceof Text ? node.parentElement : node;
    if (!el || el.closest("script,style,noscript,template")) return;
    const img = node instanceof HTMLImageElement;
    const placeholder = !img && !(node instanceof Text) && !node.value && !!node.placeholder;
    const value = img
      ? node.src
      : node instanceof Text
        ? node.data
        : placeholder
          ? node.placeholder
          : node.value;
    const rule = o.rules.find((r) => el.closest(r.selector));
    if (img && rule) node.removeAttribute("srcset");
    const known = last.get(node);
    if (
      known?.value === value &&
      known.rule?.selector === rule?.selector &&
      (img || !known.rule || known.rule.kind === rule?.kind)
    )
      return;
    tracked.delete(node);
    replaced.delete(node);
    if (!value.trim() && !img) {
      last.delete(node);
      return;
    }
    const matches = img ? [] : detector.scan(value);
    for (const m of matches) hit(m.id);
    if (rule) {
      const kind = img ? "avatar" : rule.kind;
      if (img) {
        node.src = fake(kind, value, o.seed, rule.key);
      } else if (node instanceof Text)
        node.data = value.replace(value.trim(), fake(kind, value.trim(), o.seed, rule.key));
      else if (placeholder) node.placeholder = fake(kind, value, o.seed, rule.key);
      else node.value = fake(kind, value, o.seed, rule.key);
      hit("substitute." + kind);
      replaced.set(node, ["substitute." + kind, ...matches.map((m) => m.id)]);
    } else if (!img) {
      if (matches.length && (o.replace || (inFrame && (o.auto.mode ?? "blur") === "blur"))) {
        replaced.set(
          node,
          matches.map((m) => m.id),
        );
        let out = "",
          start = 0;
        for (const m of matches) {
          if (m.index < start) {
            start = Math.max(start, m.index + m.value.length);
            continue;
          }
          const replacement =
            m.id === "email"
              ? fake("email", m.value, o.seed)
              : m.id === "connectionString"
                ? fake("connectionString", m.value, o.seed)
                : ["apiKey", "jwt", "stripe"].includes(m.id)
                  ? fake("apiKey", m.value, o.seed)
                  : "••••";
          out += value.slice(start, m.index) + replacement;
          start = m.index + m.value.length;
        }
        if (node instanceof Text) node.data = out + value.slice(start);
        else if (placeholder) node.placeholder = out + value.slice(start);
        else node.value = out + value.slice(start);
      } else if (matches.length && (o.auto.mode ?? "blur") === "blur") {
        tracked.set(node, [...new Set(matches.map((m) => m.id))]);
      }
    }
    last.set(node, {
      value: img
        ? node.src
        : node instanceof Text
          ? node.data
          : placeholder
            ? node.placeholder
            : node.value,
      rule,
    });
  };
  const visit = (root: Node) => {
    if (
      root instanceof Text ||
      root instanceof HTMLInputElement ||
      root instanceof HTMLTextAreaElement ||
      root instanceof HTMLImageElement
    )
      inspect(root);
    if (root instanceof Element && root.shadowRoot) {
      watch(root.shadowRoot);
      visit(root.shadowRoot);
    }
    for (const child of root.childNodes) visit(child);
  };
  const rescan = () => {
    visit(document);
    report();
  };
  w.__screenplayPrivacy = (next) => {
    o = next;
    detector = makeScanner(o.auto, defaults);
    rescan();
  };
  const observer = new MutationObserver((changes) => {
    for (const change of changes) {
      if (change.type === "childList") for (const node of change.addedNodes) visit(node);
      else visit(change.target);
    }
    report();
  });
  const options: MutationObserverInit = {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["placeholder", "value", "src", "srcset", "class", "id"],
  };
  observer.observe(document, options);
  function watch(root: ShadowRoot) {
    if (watched.has(root)) return;
    watched.add(root);
    observer.observe(root, options);
  }
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = attach.call(this, init);
    watch(root);
    return root;
  };
  document.addEventListener(
    "input",
    (event) => {
      if (event.target instanceof Element) visit(event.target);
      report();
    },
    true,
  );
  // Assigning input.value directly fires neither a mutation nor an input event.
  for (const proto of [HTMLInputElement.prototype, HTMLTextAreaElement.prototype]) {
    const desc = Object.getOwnPropertyDescriptor(proto, "value")!;
    Object.defineProperty(proto, "value", {
      ...desc,
      set(this: HTMLInputElement | HTMLTextAreaElement, value: string) {
        desc.set!.call(this, value);
        queueMicrotask(() => {
          inspect(this);
          report();
        });
      },
    });
  }
  if (!inFrame) w.__screenplayReport({ id: "", count: 0 });
  for (const m of urlHits(location.href, detector.scan)) hit(m.id);
  rescan();
  const tick = () => {
    if (tracked.size) report();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

export class PagePrivacy {
  private rules: SubstituteRule[] = [];
  private installed = false;
  private boxes = new Map<string, Rect[]>();
  private replacements = new Set<string>();
  private warned = new Set<string>();
  private fail!: (id: string) => void;
  readonly failure = new Promise<string>((resolve) => {
    this.fail = resolve;
  });
  constructor(
    private page: Page,
    private cfg: ScenarioConfig,
    private now: () => number,
    private log: (event: RecordedEvent) => void,
    private warn: (message: string) => void,
  ) {}
  get active() {
    return this.installed;
  }
  rects() {
    return [...this.boxes.values()].flat();
  }
  async start() {
    if (this.installed) return;
    const r = this.cfg.redact;
    if (r && !Array.isArray(r) && r.style === "replace") {
      for (const target of r.targets ?? []) {
        const selector = typeof target === "string" ? pageSelector(target) : null;
        if (typeof selector !== "string")
          throw new StepError({
            step: "substitute",
            message: "Replacement targets require a CSS selector.",
          });
        this.rules.push({ selector, kind: "auto" });
      }
    }
    if (autoConfig(this.cfg) || this.rules.length) await this.add([]);
  }
  async add(rules: readonly SubstituteRule[]) {
    const auto = autoConfig(this.cfg) ?? { rules: [] };
    const r = this.cfg.redact;
    const clean = this.cfg.clean;
    // Validate before navigation. Invalid selectors otherwise throw only inside the observer.
    const selectors = [...this.rules, ...rules].map((r) => r.selector);
    await this.page.evaluate((list) => {
      for (const css of list) document.createDocumentFragment().querySelector(css);
    }, selectors);
    this.rules.push(...rules);
    const settings: Settings = {
      rules: this.rules,
      auto,
      replace: !!r && !Array.isArray(r) && r.style === "replace",
      seed: clean && clean !== true ? (clean.seed ?? 0) : 0,
    };
    if (!this.installed) {
      const ids = new Set(createScanner(auto).ids);
      await this.page.exposeBinding("__screenplayReport", ({ frame }, input: unknown) => {
        const { id, count, rects, replaced } = decodeReport(input);
        if (!id && frame === this.page.mainFrame()) {
          for (const key of this.replacements)
            this.log({ type: "privacy", id: key, count: 0, replaced: false, t: this.now() });
          this.replacements.clear();
          for (const [key, previous] of this.boxes)
            if (previous.length) {
              this.boxes.set(key, []);
              this.log({ type: "track", id: "auto." + key, t: this.now(), rects: [] });
            }
          return;
        }
        const detected = ids.has(id);
        if (
          !detected &&
          !/^substitute\.(?:auto|name|domain|company|currency|email|avatar|apiKey|connectionString)$/.test(
            id,
          )
        )
          return;
        const t = this.now();
        if (replaced === true) this.replacements.add(id);
        if (replaced === false) this.replacements.delete(id);
        if (count || replaced !== undefined) this.log({ type: "privacy", id, count, t, replaced });
        if (count) {
          if (detected && auto.mode === "fail") this.fail(id);
          if (detected && auto.mode === "warn" && !this.warned.has(id)) {
            this.warned.add(id);
            this.warn("Privacy rule matched: " + id);
          }
        }
        if (!rects || frame !== this.page.mainFrame()) return;
        const key = "auto." + id;
        if (!this.boxes.has(id))
          this.log({ type: "redact", id: key, target: id, style: "blur", t: 0 });
        this.boxes.set(id, rects);
        this.log({ type: "track", id: key, t, rects });
      });
      this.installed = true;
    }
    const script = `(${observe.toString()})(${JSON.stringify(settings)},${scanner.toString()},${JSON.stringify(detectors)},${synthetic.toString()},${scanUrl.toString()});`;
    await this.page.addInitScript(script);
    await this.page.evaluate(script);
  }
}
