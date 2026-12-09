import { randomBytes } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      verbose: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        r2Buckets: ["FILES"],
        bindings: {
          BRIDGE_TOKEN: randomBytes(32).toString("base64url"),
        },
      },
    }),
  ],
});
