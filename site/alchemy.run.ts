import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { retain } from "alchemy/RemovalPolicy";
import { Effect } from "effect";

/** Cloudflare account ("Kevin personal") that owns the kevinmok.com zone. */
const PERSONAL_CLOUDFLARE_ACCOUNT_ID = "acf8c8ab8e58529b302051fc6e7cdc90";
const KEVINMOK_ZONE_ID = "6d970ba1305b3dbba9c16be5e72ab89d";

function stageSlug(stage: string): string {
  return stage.replaceAll("_", "-");
}

export default Alchemy.Stack(
  "screenplay-site",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const isProd = stage === "prod";

    if (isProd) {
      const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
      if (accountId !== PERSONAL_CLOUDFLARE_ACCOUNT_ID) {
        return yield* Effect.die(
          new Error(
            `Refusing to deploy screenplay.kevinmok.com to Cloudflare account ${accountId}; expected Kevin personal (${PERSONAL_CLOUDFLARE_ACCOUNT_ID}).`,
          ),
        );
      }
    }

    const website = yield* Cloudflare.Worker("Website", {
      name: isProd ? "screenplay-site" : `screenplay-site-${stageSlug(stage)}`,
      main: new URL("./src/worker.ts", import.meta.url).pathname,
      workersDev: !isProd,
      domain: isProd
        ? {
            name: "screenplay.kevinmok.com",
            zoneId: KEVINMOK_ZONE_ID,
            zoneName: "kevinmok.com",
          }
        : undefined,
      assets: {
        directory: new URL("./public", import.meta.url).pathname,
        htmlHandling: "auto-trailing-slash",
        notFoundHandling: "none",
        runWorkerFirst: ["/media/*.mp4"],
      },
      compatibility: { date: "2026-09-23" },
    }).pipe(retain(isProd));

    return {
      url: website.url,
    };
  }),
);
