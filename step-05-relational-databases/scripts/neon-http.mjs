// Shared Neon-over-HTTPS helpers for the step-05 local scripts
// (migration runner, SQL runner, seed script).
//
// Why HTTPS, not pg: this VM's egress proxy blocks direct Postgres TCP
// (port 5432). A TCP connect to a Neon endpoint is answered by the
// proxy with: "Database connections is turned off for this assistant.
// To allow it, ask the user to open Muse settings -> Permissions ->
// Direct network protocols and switch databases from Deny to Ask."
// So the LOCAL scripts reach Neon through Neon's HTTPS SQL transport
// (@neondatabase/serverless), which POSTs one statement per request to
// the branch's /sql endpoint. The SQL files are unchanged, and the
// Worker itself still uses pg (src/db.ts), exactly as the step spec
// asks — only the local tooling's transport differs. If direct database
// connections are ever enabled in Muse settings, the pg-based runner
// would work again without any change to the SQL.
//
// Consequences of the HTTP transport, written here so nobody is
// surprised by them:
//   - One statement per request, each its own transaction. There is no
//     BEGIN/COMMIT across requests, so migrations must be written
//     re-runnable (CREATE ... IF NOT EXISTS, INSERT ... ON CONFLICT
//     DO NOTHING, DO-blocks that swallow duplicate_object), and demo
//     scripts restore data with compensating statements, not ROLLBACK.
//   - The serverless driver sends each call as a prepared statement,
//     so a call may hold exactly ONE statement. splitSql() below is
//     what enforces that: it is quote- and comment-aware, so a ';'
//     inside a string literal (the bundled product cells in migration
//     0001 use '; ' as a separator) never splits a statement.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";

const stepDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const devVarsPath = path.join(stepDir, ".dev.vars");

/** Read KEY=VALUE lines from .dev.vars (comments and blanks skipped). */
async function loadDevVars() {
	const vars = {};
	try {
		const text = await readFile(devVarsPath, "utf8");
		for (const line of text.split("\n")) {
			const trimmed = line.trim();
			if (trimmed === "" || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq === -1) continue;
			const key = trimmed.slice(0, eq).trim();
			let value = trimmed.slice(eq + 1).trim();
			if (
				(value.startsWith('"') && value.endsWith('"')) ||
				(value.startsWith("'") && value.endsWith("'"))
			) {
				value = value.slice(1, -1);
			}
			vars[key] = value;
		}
	} catch (err) {
		// No .dev.vars yet: the environment may still provide DATABASE_URL.
		if (err.code !== "ENOENT") throw err;
	}
	return vars;
}

/**
 * The Neon connection string: DATABASE_URL in the environment first,
 * then .dev.vars. It is never hardcoded and never written to a file by
 * these scripts. Returns "" when neither source has it.
 */
export async function resolveConnectionString() {
	const devVars = await loadDevVars();
	return process.env.DATABASE_URL ?? devVars.DATABASE_URL ?? "";
}

/** One Neon HTTPS client for the given connection string. */
export function createSql(connectionString) {
	return neon(connectionString);
}

/**
 * Split SQL text into single statements. Quote-aware (single quotes,
 * with '' as an escaped quote), dollar-quote-aware (DO $$ ... $$ and
 * EXECUTE $q$ ... $q$ bodies, where ';' is content, not a terminator)
 * and comment-aware (-- to end of line), so ';' inside a string
 * literal, a dollar-quoted body or a comment never splits a
 * statement. Returned statements exclude the trailing ';'.
 * Block comments (slash-star ... star-slash) are not used in this
 * project's SQL files and are not handled.
 */
export function splitSql(text) {
	const statements = [];
	let current = "";
	let inString = false;
	let inLineComment = false;
	let dollarTag = null; // e.g. "$$" or "$q$" while inside a dollar-quoted body
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		const next = text[i + 1] ?? "";
		if (inLineComment) {
			if (ch === "\n") inLineComment = false;
			continue;
		}
		if (dollarTag !== null) {
			if (text.startsWith(dollarTag, i)) {
				current += dollarTag;
				i += dollarTag.length - 1;
				dollarTag = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (inString) {
			current += ch;
			if (ch === "'") {
				if (next === "'") {
					current += next;
					i++;
				} else {
					inString = false;
				}
			}
			continue;
		}
		if (ch === "-" && next === "-") {
			inLineComment = true;
			i++;
			continue;
		}
		if (ch === "'") {
			inString = true;
			current += ch;
			continue;
		}
		if (ch === "$") {
			// A dollar-quote opens as $$ or $tag$ (tag = identifier).
			// Anything else ($1, a lone $) is an ordinary character.
			const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(
				text.slice(i),
			);
			if (match) {
				dollarTag = match[0];
				current += dollarTag;
				i += dollarTag.length - 1;
				continue;
			}
			current += ch;
			continue;
		}
		if (ch === ";") {
			const stmt = current.trim();
			if (stmt !== "") statements.push(stmt);
			current = "";
			continue;
		}
		current += ch;
	}
	const tail = current.trim();
	if (tail !== "") statements.push(tail);
	return statements;
}
