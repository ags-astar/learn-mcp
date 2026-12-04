// Neon Postgres access for step 05.
//
// The business database (sales data) lives in Neon, reached with
// node-postgres (pg) — the driver Neon recommends with Hyperdrive, which
// step 6 adds. Auth data stays in D1; the KV notes store of steps 2–4
// is gone in this step — the sales tools read this database instead.
//
// One Client per call, opened and closed inside queryDb: the Worker is
// stateless, so no connection is ever kept in module state between
// requests. Tools never build SQL from model input — they call queryDb
// with fixed SQL text and parameters (see the three read-only tools).
//
// Transport: `pg` is the production transport (DATABASE_TRANSPORT
// unset, or anything other than "https"). When
// DATABASE_TRANSPORT === "https", queryDb runs the same fixed SQL over
// Neon's HTTPS SQL transport (@neondatabase/serverless, fetch-based)
// instead. That switch exists only for the test harness: this VM's
// egress proxy blocks direct Postgres TCP (port 5432) from the Vitest
// isolate too ("There was an error establishing an SSL connection" via
// pg-cloudflare's socket), so the tests — which run against a real
// Neon test branch — cannot use pg at all here. Production never sets
// the flag, so production always uses pg. See NOTES.md ("Test
// transport, honestly recorded").

import { Client, type QueryResultRow } from "pg";
import { neon } from "@neondatabase/serverless";

/**
 * Create a pg Client from the Worker's DATABASE_URL secret (the Neon
 * pooled connection string, set with `wrangler secret put DATABASE_URL`
 * in production and in .dev.vars for local runs).
 *
 * Every Client gets an error listener — the step prompt requires it:
 * without one, a dropped idle connection surfaces as an unhandled
 * 'error' event and crashes the request. With it, the failure is logged
 * and the next request opens a fresh client.
 */
export function createDbClient(env: Env): Client {
	const connectionString = env.DATABASE_URL;
	if (!connectionString) {
		throw new Error(
			"DATABASE_URL is not set. Set the Neon pooled connection string " +
				"as a Wrangler secret (production) or in .dev.vars (local runs).",
		);
	}
	const client = new Client({ connectionString });
	client.on("error", (err) => {
		console.error("[db] idle client error", err);
	});
	return client;
}

function requireConnectionString(env: Env): string {
	const connectionString = env.DATABASE_URL;
	if (!connectionString) {
		throw new Error(
			"DATABASE_URL is not set. Set the Neon pooled connection string " +
				"as a Wrangler secret (production) or in .dev.vars (local runs).",
		);
	}
	return connectionString;
}

/**
 * Run one parameterized query against Neon and return its rows.
 * `text` is fixed SQL written by us — never SQL from the model — and
 * `params` are bound values ($1, $2, ...), so user input can never
 * change the shape of the query.
 */
export async function queryDb<T extends QueryResultRow>(
	env: Env,
	text: string,
	params: unknown[] = [],
): Promise<T[]> {
	const connectionString = requireConnectionString(env);
	if (env.DATABASE_TRANSPORT === "https") {
		// Test-only transport (see the header comment): the same fixed
		// SQL, the same parameters, over Neon's HTTPS endpoint. The
		// driver returns rows as plain objects, like pg's result.rows.
		const sql = neon(connectionString);
		const rows = (await sql(text, params)) as T[];
		return rows;
	}
	const client = createDbClient(env);
	try {
		await client.connect();
		const result = await client.query<T>(text, params);
		return result.rows;
	} finally {
		// The client is per-call, so close it even on failure; a failed
		// close (already-broken connection) is not a query failure.
		await client.end().catch(() => undefined);
	}
}
