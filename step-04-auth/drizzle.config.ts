import { defineConfig } from "drizzle-kit";

// Generates the D1 migration SQL from src/auth-schema.ts.
// The schema is Better Auth's (produced by `npx auth generate`); this
// config only turns it into versioned SQL in migrations/.
export default defineConfig({
	schema: "./src/auth-schema.ts",
	out: "./migrations",
	dialect: "sqlite",
});
