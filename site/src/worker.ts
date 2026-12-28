interface AssetsBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface Env {
  readonly ASSETS: AssetsBinding;
}

const MP4_CACHE_REVALIDATE = "public, max-age=0, must-revalidate";
const MP4_CACHE_VERSIONED = "public, max-age=31536000, immutable";

function parseByteRange(
  header: string,
  total: number,
): { readonly start: number; readonly end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;

  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart === "" && rawEnd === "") return null;

  if (rawStart === "") {
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return null;
    const start = Math.max(0, total - suffixLength);
    return { start, end: total - 1 };
  }

  const start = Number.parseInt(rawStart, 10);
  const end = rawEnd === "" ? total - 1 : Math.min(Number.parseInt(rawEnd, 10), total - 1);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= total ||
    start > end
  ) {
    return null;
  }
  return { start, end };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return env.ASSETS.fetch(request);
    }

    const reqUrl = new URL(request.url);
    const cacheControl = reqUrl.searchParams.has("v") ? MP4_CACHE_VERSIONED : MP4_CACHE_REVALIDATE;
    const assetUrl = new URL(request.url);
    assetUrl.search = "";

    const rangeHeader = request.headers.get("range");
    if (!rangeHeader) {
      const upstream = await env.ASSETS.fetch(new Request(assetUrl, { method: request.method }));
      const headers = new Headers(upstream.headers);
      headers.set("accept-ranges", "bytes");
      if (upstream.ok) {
        headers.set("cache-control", cacheControl);
      }
      return new Response(request.method === "HEAD" ? null : upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
      });
    }

    const upstream = await env.ASSETS.fetch(new Request(assetUrl, { method: "GET" }));
    if (!upstream.ok) {
      return upstream;
    }

    const bytes = new Uint8Array(await upstream.arrayBuffer());
    const total = bytes.byteLength;
    const parsed = parseByteRange(rangeHeader, total);
    if (!parsed) {
      return new Response(null, {
        status: 416,
        headers: {
          "accept-ranges": "bytes",
          "content-range": `bytes */${total}`,
        },
      });
    }

    const { start, end } = parsed;
    const chunk = bytes.subarray(start, end + 1);
    const headers = new Headers(upstream.headers);
    headers.set("accept-ranges", "bytes");
    headers.set("content-range", `bytes ${start}-${end}/${total}`);
    headers.set("content-length", String(chunk.byteLength));
    headers.set("cache-control", cacheControl);

    return new Response(request.method === "HEAD" ? null : chunk, {
      status: 206,
      headers,
    });
  },
};
