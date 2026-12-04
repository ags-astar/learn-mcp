// Local type augmentations for this step. The generated
// worker-configuration.d.ts (from `wrangler types`) only knows the bindings
// and vars in wrangler.jsonc plus the secrets in .dev.vars; these two
// declarations cover what it cannot see:
//   - BETTER_AUTH_URL: an optional local override (see auth.ts), set in
//     .dev.vars for local development only.
//   - DATABASE_URL: the Neon pooled connection string, set as a Wrangler
//     secret in production and in .dev.vars for local runs (see db.ts).
//     Optional here because it is not in .dev.vars by default — if it is
//     ever added there, `wrangler types` generates it and this line
//     should be removed to avoid a duplicate declaration.
//   - "*.sql?raw": Vitest's raw-text import of the migration file, used by
//     test/helpers.ts to apply the schema to the test D1.
//   - DATABASE_TRANSPORT: "https" selects Neon's HTTPS SQL transport in
//     queryDb instead of pg (test harness only — this VM's egress proxy
//     blocks direct Postgres TCP; production never sets it, so
//     production always uses pg). Optional; unset means pg.
interface Env {
	BETTER_AUTH_URL?: string;
	DATABASE_URL?: string;
	DATABASE_TRANSPORT?: string;
}

declare module "*.sql?raw" {
	const content: string;
	export default content;
}
