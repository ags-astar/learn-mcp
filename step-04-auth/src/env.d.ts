// Local type augmentations for this step. The generated
// worker-configuration.d.ts (from `wrangler types`) only knows the bindings
// and vars in wrangler.jsonc plus the secrets in .dev.vars; these two
// declarations cover what it cannot see:
//   - BETTER_AUTH_URL: an optional local override (see auth.ts), set in
//     .dev.vars for local development only.
//   - "*.sql?raw": Vitest's raw-text import of the migration file, used by
//     test/helpers.ts to apply the schema to the test D1.
interface Env {
	BETTER_AUTH_URL?: string;
}

declare module "*.sql?raw" {
	const content: string;
	export default content;
}
