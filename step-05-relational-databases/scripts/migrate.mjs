// Migration runner for step 05.
//
// Applies the numbered SQL files in db/migrations/ in order, and records
// which ones ran in public.schema_migrations (filename + applied_at), so
// each migration runs exactly once per database.
//
// Usage:
//   npm run migrate            apply pending migrations to the database
//                              DATABASE_URL points at (see below)
//   npm run migrate -- --list  list the migration files in apply order
//                              (needs no database connection)
//
// The connection string comes from DATABASE_URL in the environment, or
// from .dev.vars in this folder (the same file wrangler dev reads). It is
// never hardcoded and never committed: .dev.vars is gitignored, and the
// Worker gets it as a Wrangler secret in production. Point it at the
// step-05 Neon branch for real runs, and at the dev branch when
// experimenting (the dev branch is where scripts/anomalies.sql runs).
// With no DATABASE_URL (and no --list) the runner exits 1 with a clear
// message instead of guessing.
//
// Transport: the runner reaches Neon over HTTPS, not pg (see
// scripts/neon-http.mjs for why: this VM's egress proxy blocks direct
// Postgres TCP). Each statement is one HTTPS request and its own
// transaction, so there is no BEGIN/COMMIT around a whole file —
// migrations must be written re-runnable (CREATE ... IF NOT EXISTS,
// INSERT ... ON CONFLICT DO NOTHING, DO-blocks that swallow
// duplicate_object). A file is recorded only after every statement in
// it succeeds, so a failed run can be re-run and converges.
//
// Why a runner in this project, and not psql by hand: the step's
// submission checklist requires the migrations to run cleanly on a fresh
// branch, and the same command must work for the deploy, the tests and a
// fresh checkout. The runner is that one command, and its record table
// is the proof of which migrations a branch already has.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	createSql,
	resolveConnectionString,
	splitSql,
} from "./neon-http.mjs";

const stepDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const migrationsDir = path.join(stepDir, "db", "migrations");

/** Migration filenames in apply order (lexical = numeric for 0001, 0002, ...). */
async function listMigrations() {
	const entries = await readdir(migrationsDir);
	return entries.filter((name) => name.endsWith(".sql")).sort();
}

async function main() {
	const args = process.argv.slice(2);
	const files = await listMigrations();

	if (args.includes("--list")) {
		for (const file of files) console.log(file);
		if (files.length === 0) console.log("(no migrations found)");
		return;
	}

	const connectionString = await resolveConnectionString();
	if (connectionString === "") {
		console.error(
			"DATABASE_URL is not set. Set it in the environment or in .dev.vars\n" +
				"(copy .dev.vars.example to .dev.vars and fill in the Neon pooled\n" +
				"connection string for the step-05 branch). Never commit .dev.vars.",
		);
		process.exit(1);
	}

	const sql = createSql(connectionString);
	await sql`CREATE TABLE IF NOT EXISTS public.schema_migrations (
		filename TEXT PRIMARY KEY,
		applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
	)`;
	const appliedRows =
		await sql`SELECT filename FROM public.schema_migrations`;
	const applied = new Set(appliedRows.map((row) => row.filename));

	for (const file of files) {
		if (applied.has(file)) {
			console.log(`skip ${file} (already applied)`);
			continue;
		}
		const text = await readFile(path.join(migrationsDir, file), "utf8");
		const statements = splitSql(text);
		console.log(`apply ${file} (${statements.length} statements) ...`);
		for (const statement of statements) {
			await sql([statement]);
		}
		await sql`INSERT INTO public.schema_migrations (filename) VALUES (${file})`;
		console.log(`applied ${file}`);
	}
	console.log("migrations up to date.");
}

main().catch((err) => {
	console.error("migration failed:", err.message ?? err);
	process.exit(1);
});
