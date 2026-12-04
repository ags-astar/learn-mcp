import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The sales tests are split in two, because the Workers isolate has
// no outbound network on this VM (its fetch cannot complete a TLS
// handshake, even to example.com — see NOTES.md "Test transport,
// honestly recorded"):
//   - test/sales.test.ts runs HERE, in the isolate: tool wiring,
//     validation, annotations and recoverable errors, with no database.
//   - test/sales-live.test.ts runs in Node under vitest.live.config.ts
//     (see `npm run test:live`): the same tool functions against a real
//     Neon test branch, and only when the run provides its pooled
//     connection string as TEST_DATABASE_URL on the npm test command
//     line — a transient environment variable, never written to a file.
//     Without it the live tests skip and the other tests run as usual.
// TEST_DATABASE_TRANSPORT selects the transport the tests use to reach
// Neon: "pg" (the default, what production uses) or "https" (Neon's
// HTTPS SQL transport, for this VM, whose egress proxy blocks direct
// Postgres TCP — see scripts/neon-http.mjs).
const testVars: Record<string, string> = {};
if (process.env.TEST_DATABASE_URL) {
	testVars.DATABASE_URL = process.env.TEST_DATABASE_URL;
}
if (process.env.TEST_DATABASE_TRANSPORT) {
	testVars.DATABASE_TRANSPORT = process.env.TEST_DATABASE_TRANSPORT;
}

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			// Miniflare's V4 worker options carry plain-text variables
			// under `bindings` (not `vars`): each entry becomes a text
			// binding in the isolate env.
			miniflare: { bindings: testVars },
		}),
	],
	test: {
		// The live tests (test/sales-live.test.ts) run in Node under
		// vitest.live.config.ts, never here: they import pg (via
		// src/db.ts), which cannot load in the Workers isolate.
		exclude: ["test/sales-live.test.ts", "**/node_modules/**", "**/dist/**"],
	},
});
