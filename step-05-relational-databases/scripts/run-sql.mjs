// Run a SQL file statement by statement over Neon's HTTPS transport,
// printing SELECT results. Used for scripts/anomalies.sql (the demo
// script) and any other ad-hoc SQL file.
//
// Usage:
//   DATABASE_URL=<dev-branch pooled connection string> \
//     node scripts/run-sql.mjs scripts/anomalies.sql
// (DATABASE_URL may also come from .dev.vars, like the migration
// runner. Never commit .dev.vars, and never paste a connection string
// into a file or a chat message.)
//
// Each statement is one HTTPS request and its own transaction (see
// scripts/neon-http.mjs), so a file run through here must not rely on
// BEGIN/ROLLBACK across statements: restore data with compensating
// statements instead.

import { readFile } from "node:fs/promises";
import {
	createSql,
	resolveConnectionString,
	splitSql,
} from "./neon-http.mjs";

async function main() {
	const file = process.argv[2];
	if (!file) {
		console.error("usage: node scripts/run-sql.mjs <file.sql>");
		process.exit(1);
	}
	const connectionString = await resolveConnectionString();
	if (connectionString === "") {
		console.error(
			"DATABASE_URL is not set. Set it in the environment or in .dev.vars.",
		);
		process.exit(1);
	}
	const sql = createSql(connectionString);
	const text = await readFile(file, "utf8");
	const statements = splitSql(text);
	for (const statement of statements) {
		const result = await sql([statement]);
		if (/^\s*select\b/i.test(statement)) {
			console.log(`-- ${statement.replace(/\s+/g, " ").slice(0, 100)}`);
			console.table(result);
		} else {
			console.log(
				`ok: ${statement.replace(/\s+/g, " ").slice(0, 100)}` +
					(Array.isArray(result)
						? ` (${result.length} row(s))`
						: ""),
			);
		}
	}
}

main().catch((err) => {
	console.error("run-sql failed:", err.message ?? err);
	process.exit(1);
});
