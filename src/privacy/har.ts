import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { BrowserContext, Response } from "playwright";
import { Schema } from "effect";
import type { Network } from "./config.js";
import { createScanner } from "./auto-pii.js";
import { BrowserError } from "../errors.js";

const sensitive =
  /auth(?:orization|entication)?$|cookie|token|secret|password|passwd|api[-_]?key|session|signature|credential|csrf|xsrf|^key$|^code$/i;
const secrets = createScanner({ rules: ["jwt", "apiKey"] });
function scrubText(text: string) {
  let clean = text
    .replace(/(https?:\/\/)[^/\s"]+@/gi, "$1")
    .replace(
      /(\b(?:access[_-]?token|refresh[_-]?token|password|api[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["'])[^"']+/gi,
      "$1[redacted]",
    )
    .replace(/\b(?:Bearer|Basic)\s+[\w.+~/-]+=*/gi, "[redacted]")
    .replace(
      /([?&](?:[\w.-]*(?:token|password|secret|signature|api[_-]?key)|key|code)=)[^&#\s"']+/gi,
      "$1redacted",
    );
  for (const m of secrets.scan(clean).reverse())
    clean = clean.slice(0, m.index) + "[redacted]" + clean.slice(m.index + m.value.length);
  return clean;
}

export function scrubHeaders(headers: Record<string, string>, extra: string[] = []) {
  const drop = new Set(extra.map((s) => s.toLowerCase()));
  return Object.fromEntries(
    Object.entries(headers)
      .filter(
        ([name]) => !sensitive.test(name) && !/auth/i.test(name) && !drop.has(name.toLowerCase()),
      )
      .map(([name, value]) => [name, scrubText(value)]),
  );
}
function scrubUrl(raw: string) {
  const url = new URL(raw);
  url.username = url.password = url.hash = "";
  for (const key of new Set(url.searchParams.keys()))
    if (sensitive.test(key)) url.searchParams.set(key, "redacted");
  return scrubText(url.href);
}
const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
function scrubBody(text: string, mime: string) {
  if (/json/i.test(mime) && text.trim()) {
    return JSON.stringify(json(text), (key, value: unknown) =>
      sensitive.test(key) ? "[redacted]" : typeof value === "string" ? scrubText(value) : value,
    );
  }
  return scrubText(text);
}
const Header = Schema.Struct({ name: Schema.String, value: Schema.String });
const Entry = Schema.Struct({
  time: Schema.Finite,
  request: Schema.Struct({
    method: Schema.String,
    url: Schema.String,
    postData: Schema.optional(Schema.Struct({ text: Schema.String })),
  }),
  response: Schema.Struct({
    status: Schema.Finite,
    headers: Schema.mutable(Schema.Array(Header)),
    content: Schema.Struct({
      text: Schema.optional(Schema.String),
      encoding: Schema.optional(Schema.String),
    }),
  }),
});
const readHar = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ log: Schema.Struct({ entries: Schema.mutable(Schema.Array(Entry)) }) }),
  ),
);
function headers(input: Record<string, string>, options: Network) {
  return Object.entries(scrubHeaders(input, options.scrubHeaders)).map(([name, value]) => ({
    name,
    value,
  }));
}
// Also remove credentials reflected into otherwise innocuous fields by an echo endpoint.
function remember(headers: Record<string, string>, options: Network, values: Set<string>) {
  const kept = scrubHeaders(headers, options.scrubHeaders);
  for (const [name, raw] of Object.entries(headers)) {
    if (Object.hasOwn(kept, name)) continue;
    if (/cookie/i.test(name)) {
      for (const pair of raw.split(/;|\n/)) {
        const [, value] = pair.trim().split(/=(.*)/);
        if (value && value.length >= 6) values.add(value);
      }
    } else {
      const value = raw.replace(/^(?:Bearer|Basic)\s+/i, "");
      if (value.length >= 6) values.add(value);
    }
  }
}
async function record(response: Response, options: Network, values: Set<string>) {
  const request = response.request();
  const status = response.status();
  const mimeType = response.headers()["content-type"] ?? "";
  if (mimeType.startsWith("text/event-stream"))
    throw new BrowserError({ message: "Streaming responses cannot be recorded in a HAR." });
  const [sent, received] = await Promise.all([request.allHeaders(), response.allHeaders()]);
  remember(sent, options, values);
  remember(received, options, values);
  for (const [key, value] of new URL(request.url()).searchParams)
    if (sensitive.test(key) && value.length >= 6) values.add(value);
  const buffer = status >= 300 && status < 400 ? Buffer.alloc(0) : await response.body();
  const binary =
    /^(?:image\/(?!svg)|audio\/|video\/|font\/|application\/(?:octet-stream|wasm|font|pdf|zip))/i.test(
      mimeType,
    );
  const text = binary ? buffer.toString("base64") : scrubBody(buffer.toString(), mimeType);
  const timing = request.timing();
  const time = Math.max(0, timing.responseEnd);
  const common = { httpVersion: "HTTP/1.1", cookies: [], headersSize: -1, bodySize: -1 };
  const post = request.postData();
  const type = request.headers()["content-type"] ?? "";
  return {
    startedDateTime: new Date(timing.startTime).toISOString(),
    time,
    cache: {},
    timings: { send: 0, wait: time, receive: 0 },
    request: {
      ...common,
      method: request.method(),
      url: scrubUrl(request.url()),
      headers: headers(request.headers(), options),
      queryString: [],
      ...(post && /json/i.test(type)
        ? { postData: { mimeType: type, text: scrubBody(post, type) } }
        : {}),
    },
    response: {
      ...common,
      status,
      statusText: scrubText(response.statusText()),
      headers: headers(response.headers(), options),
      redirectURL: scrubText(response.headers().location ?? ""),
      content: { mimeType, size: buffer.length, text, ...(binary ? { encoding: "base64" } : {}) },
    },
  };
}

/** Install before navigation. No unsanitized HAR or separate response attachment ever reaches disk. */
export async function networkFixture(context: BrowserContext, options: Network) {
  const file = resolve(options.har);
  if (options.mode === "replay") {
    const entries = readHar(readFileSync(file, "utf8")).log.entries;
    const used = new Set<(typeof entries)[number]>();
    await context.route("**/*", async (route) => {
      const req = route.request();
      const url = scrubUrl(req.url());
      const matches = entries.filter(
        ({ request: r }) =>
          r.method === req.method() &&
          scrubUrl(r.url) === url &&
          (!r.postData ||
            r.postData.text ===
              scrubBody(req.postData() ?? "", req.headers()["content-type"] ?? "")),
      );
      const entry = matches.find((e) => !used.has(e)) ?? matches.at(-1);
      if (!entry) return route.abort("blockedbyclient");
      used.add(entry);
      const ms = Math.min(entry.time, options.clampLatencyMs ?? 0);
      if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
      const { content, status, headers } = entry.response;
      const body = Buffer.from(
        content.text ?? "",
        content.encoding === "base64" ? "base64" : "utf8",
      );
      await route.fulfill({
        status,
        body,
        headers: Object.fromEntries(
          headers
            .filter((h) => !/^(?:content-encoding|content-length|transfer-encoding)$/i.test(h.name))
            .map((h) => [h.name, h.value]),
        ),
      });
    });
    await context.routeWebSocket("**/*", (socket) => socket.close());
  }
  const values = new Set<string>();
  const pending: Promise<Awaited<ReturnType<typeof record>> | BrowserError>[] = [];
  const collect = (response: Response) => {
    if (!/^https?:/.test(response.url())) return;
    // Bind rejection immediately. The scenario may keep running before it calls finish.
    pending.push(
      record(response, options, values).catch(
        () =>
          new BrowserError({
            message: "A network response could not be scrubbed. No fixture was saved.",
          }),
      ),
    );
  };
  if (options.mode === "record") context.on("response", collect);
  return async () => {
    if (options.mode !== "record") return;
    context.off("response", collect);
    const entries = await Promise.all(pending);
    for (const entry of entries) if (entry instanceof BrowserError) throw entry;
    const redactEcho = (_key: string, value: unknown) => {
      if (typeof value !== "string") return value;
      let clean = value;
      for (const secret of values) clean = clean.replaceAll(secret, "[redacted]");
      return clean;
    };
    mkdirSync(dirname(file), { recursive: true });
    const temp = file + "." + randomUUID();
    writeFileSync(
      temp,
      JSON.stringify(
        { log: { version: "1.2", creator: { name: "screenplay", version: "1" }, entries } },
        redactEcho,
        2,
      ),
      { mode: 0o600 },
    );
    renameSync(temp, file);
  };
}
