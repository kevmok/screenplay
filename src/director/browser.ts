import { Option, Schema } from "effect";
import type { Page } from "playwright";
import { NAME_HELPER_SCRIPT } from "../browser.js";
import { scanner } from "../privacy/auto-pii.js";
import { Rect } from "../schema/manifest.js";
import type { TerminalConfig } from "../surfaces/config.js";
import { secretMatches, secretRules } from "../surfaces/secret-mask.js";
import type { Emit } from "./signals.js";

// Install at document creation in an isolated world. Page scripts must never receive
// the scenario's secret literals, environment or matching expressions.
function maskDocument(
  literals: [string, string][],
  regex: [string, string][],
  makeScanner: typeof scanner,
  find: typeof secretMatches,
) {
  const builtin = makeScanner({ rules: ["apiKey", "jwt", "stripe"] }, []);
  const values = new Map(literals);
  const patterns = regex.map(([id, pattern]) => ({ id, re: new RegExp(pattern, "gu") }));
  const mask = (value: string) => {
    const matches = find(value, values, patterns, builtin.scan);
    if (!matches.length) return value;
    const masked = value.split("");
    for (const hit of matches) masked.fill("•", hit.index, hit.index + hit.value.length);
    return masked.join("");
  };
  function visit(node: Node) {
    if (node instanceof Text && !node.parentElement?.closest("script,style,noscript,template")) {
      const safe = mask(node.data);
      if (safe !== node.data) node.data = safe;
    } else if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
      const safe = mask(node.value);
      if (safe !== node.value) node.value = safe;
      const hint = mask(node.placeholder);
      if (hint !== node.placeholder) node.placeholder = hint;
    } else for (const child of node.childNodes) visit(child);
  }
  new MutationObserver((changes) => {
    for (const change of changes)
      if (change.type === "childList") change.addedNodes.forEach(visit);
      else visit(change.target);
  }).observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["value", "placeholder"],
  });
  document.addEventListener(
    "input",
    (ev) => {
      if (ev.target instanceof Element) visit(ev.target);
    },
    true,
  );
  visit(document);
}

// Only geometry crosses the binding. Coalesce a burst of changes at the next paint and
// prefer the toast over incidental changes to a larger container.
function observeDocument() {
  if (window !== window.top) return;
  const report = Reflect.get(window, "__screenplayActivity");
  let pending: Element | undefined;
  const toast = '[role="alert"],[role="status"],[aria-live],.toast,[data-toast]';
  new MutationObserver((changes) => {
    for (const c of changes) {
      const node = c.addedNodes[0] ?? c.target;
      const el = node instanceof Element ? node : node.parentElement;
      if (!el || el.closest("head,script,style")) continue;
      if (!pending)
        requestAnimationFrame(() => {
          if (!pending) return;
          const { x, y, width, height } = pending.getBoundingClientRect();
          pending = undefined;
          if (
            width &&
            height &&
            x < innerWidth &&
            y < innerHeight &&
            x + width > 0 &&
            y + height > 0
          )
            report({ x, y, width, height });
        });
      pending = el.closest(toast) ?? el.querySelector(toast) ?? pending ?? el;
    }
  }).observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["hidden", "class", "aria-hidden"],
  });
}

const decodeRect = Schema.decodeUnknownOption(
  Rect.check(Schema.makeFilter((r) => r.width > 0 && r.height > 0)),
);

export async function instrumentBrowser(
  page: Page,
  config: TerminalConfig,
  emit: Emit,
  correlationHeader?: string,
) {
  const { values, patterns } = secretRules(config);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    worldName: "screenplay-mask",
    runImmediately: true,
    source: `${NAME_HELPER_SCRIPT}\n(${maskDocument.toString()})(${JSON.stringify([...values])}, ${JSON.stringify(patterns.map(({ id, re }) => [id, re.source]))}, ${scanner.toString()}, ${secretMatches.toString()})`,
  });
  await page.exposeBinding("__screenplayActivity", ({ frame }, data: unknown) => {
    const rect = decodeRect(data);
    if (frame === page.mainFrame() && Option.isSome(rect))
      emit("browser.dom", { rect: rect.value });
  });
  await page.addInitScript(observeDocument);
  await page.evaluate(observeDocument);
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame() && frame.url() !== "about:blank") emit("browser.nav");
  });
  const header = correlationHeader?.toLowerCase();
  if (header)
    page.on("request", (request) => {
      const correlationId = request.headers()[header];
      if (correlationId) emit("browser.request", { correlationId });
    });
  page.on("response", (response) => {
    const req = response.request();
    const value = header && (response.headers()[header] ?? req.headers()[header]);
    if (!value && !["fetch", "xhr", "document"].includes(req.resourceType())) return;
    // Never log a body, cookies, arbitrary headers or a URL query.
    const url = URL.parse(response.url());
    if (!url || !["http:", "https:"].includes(url.protocol)) return;
    emit("browser.response", {
      correlationId: value || undefined,
      detail: `${req.method()} ${url.pathname} → ${response.status()}`,
    });
  });
}
