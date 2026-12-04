// Seed script for step 05: copy the demo company's data into your own.
//
// The migrations load one year of sample sales into a demo company
// (org_id 'demo-stockroom'). Your signed-in account belongs to a
// different company (your Better Auth organization), so it sees
// nothing until the demo data is copied into your company. This script
// does that copy.
//
// Usage:
//   DATABASE_URL=<step-05 branch pooled connection string> \
//     node scripts/seed-my-company.mjs <your-org-id>
// (DATABASE_URL may also come from .dev.vars, like the migration
// runner. Never commit .dev.vars, and never paste a connection string
// into a file or a chat message.)
//
// The target org id is a command-line argument, never hardcoded: it is
// your organization id from the step-04 sign-in (find it in the
// organization table of the step-05 D1 database, or in the token your
// client receives). The copy is idempotent (ON CONFLICT DO NOTHING),
// so running it twice is safe. Tables are copied parents-first so the
// foreign keys (which all include org_id) are satisfied at every step.

import {
	createSql,
	resolveConnectionString,
} from "./neon-http.mjs";

const DEMO_ORG_ID = "demo-stockroom";

async function countFor(sql, table, orgId) {
	const rows = await sql([
		`SELECT COUNT(*) AS n FROM sales.${table} WHERE org_id = '${orgId.replace(/'/g, "''")}'`,
	]);
	return Number(rows[0].n);
}

async function main() {
	const targetOrgId = process.argv[2];
	if (!targetOrgId || /\s/.test(targetOrgId)) {
		console.error(
			"usage: node scripts/seed-my-company.mjs <your-org-id>\n" +
				"  <your-org-id> is your Better Auth organization id " +
				"(no spaces). It is never written to a file.",
		);
		process.exit(1);
	}
	if (targetOrgId === DEMO_ORG_ID) {
		console.error(
			`refusing to copy the demo data onto itself (${DEMO_ORG_ID}). ` +
				"Pass your own organization id.",
		);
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

	// Columns are listed explicitly (never SELECT *): the INSERT adds
	// the target org_id, so the SELECT must name the remaining columns.
	const tables = {
		customers: ["customer_id", "customer_name", "customer_email", "customer_city"],
		categories: ["category_id", "category_name"],
		products: ["product_id", "product_name", "catalog_unit_price", "category_id"],
		orders: ["order_id", "order_date", "customer_id"],
		order_items: ["order_id", "product_id", "unit_price", "quantity"],
	};
	// Table and column names come from the fixed map above, never from
	// input, so they are interpolated into the statement text. Org ids
	// are quoted literals with ' doubled (the driver sends one statement
	// per call, and identifiers cannot be bound parameters).
	const quote = (value) => `'${value.replace(/'/g, "''")}'`;
	for (const [table, columns] of Object.entries(tables)) {
		const before = await countFor(sql, table, targetOrgId);
		await sql([
			`INSERT INTO sales.${table} (org_id, ${columns.join(", ")}) ` +
				`SELECT ${quote(targetOrgId)} AS org_id, ${columns.join(", ")} ` +
				`FROM sales.${table} WHERE org_id = ${quote(DEMO_ORG_ID)} ` +
				`ON CONFLICT DO NOTHING`,
		]);
		const after = await countFor(sql, table, targetOrgId);
		console.log(`${table}: ${after - before} copied (${after} total for ${targetOrgId})`);
	}
	console.log(`seeded ${targetOrgId} from ${DEMO_ORG_ID}.`);
}

main().catch((err) => {
	console.error("seed failed:", err.message ?? err);
	process.exit(1);
});
