import { defineConfig } from "vitest/config";

// The live sales tests (test/sales-live.test.ts) run in plain Node, NOT
// through the Cloudflare Vitest plugin: the Workers isolate has no
// outbound network on this VM (its fetch cannot complete a TLS
// handshake, even to example.com), so no in-isolate test can reach
// Neon, by pg or by HTTPS. These tests call the same tool functions
// the Worker registers, in Node, over the HTTPS transport (see
// NOTES.md "Test transport, honestly recorded").
//
// Needs TEST_DATABASE_URL on the command line: the pooled connection
// string of a Neon branch made for the run — a transient environment
// variable, never written to a file. Without it the file skips.
// TEST_DATABASE_TRANSPORT selects the transport ("https" by default
// here; "pg" where direct connections are allowed).
export default defineConfig({
	test: {
		include: ["test/sales-live.test.ts"],
		environment: "node",
	},
});
