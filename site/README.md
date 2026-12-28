# screenplay website (`screenplay.kevinmok.com`)

Static showcase site built in the **Multiplane Gate** design and deployed to Cloudflare Workers Static Assets with **Alchemy** (`alchemy.run.ts`). A small Worker handler (`src/worker.ts`) runs only for `/media/*.mp4` (`runWorkerFirst: ["/media/*.mp4"]`) to serve RFC 9110 `206 Partial Content` byte ranges for Safari/iOS video playback while all HTML, CSS, JS, fonts, and images serve directly from Workers Static Assets.

`kevinmok.com` stays untouched on Railway (`CNAME z13bd1rd.up.railway.app`). Because `kevinmok.com`'s DNS is already hosted on Cloudflare (`Kevin personal` account, zone `6d970ba1305b3dbba9c16be5e72ab89d`), Alchemy attaches `screenplay.kevinmok.com` directly as a Worker Custom Domain—automatically managing the subdomain DNS record and TLS certificate.

## Local preview

Zero-auth local preview (supports HTTP 206 byte-range video scrubbing):

```bash
cd site
bun run preview
# Open http://localhost:4388
```

Or through Alchemy + `workerd`:

```bash
cd site
bun run dev
```

## Deploying with Alchemy

First time on a machine, configure Cloudflare credentials for your `Kevin personal` account (`acf8c8ab8e58529b302051fc6e7cdc90`):

```bash
cd site
bunx alchemy profile edit
```

(Or set `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID=acf8c8ab8e58529b302051fc6e7cdc90` in your shell or `site/.env`.)

Preview / dev deploy (`*.workers.dev` URL, does not touch `screenplay.kevinmok.com`):

```bash
cd site
bun run plan
bun run deploy
```

Production deploy (`https://screenplay.kevinmok.com`):

```bash
cd site
bun run plan:prod
bun run deploy:prod
```

## Dropping in the finished "ONE MORE" promo film

The hero theater currently plays Screenplay's 1080p60 showcase clip (`public/media/promo.mp4`) with `preload="none"` so initial page load stays fast.

To swap in the final promo cut, replace two files:

1. `site/public/media/promo.mp4` — H.264 MP4 with `faststart` (`-movflags +faststart`) for instant byte-range streaming.
2. `site/public/media/promo-poster.webp` — matching 16:9 poster frame.

Update the chapter jump timestamps (`data-seek`) inside `site/public/index.html` under `#film-chapters` to match your final cut, then run `bun run deploy:prod`.
