import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	answerBusinessQuestionTool,
	BUSINESS_QUESTIONS,
	compareDesignsTool,
	describeSchemaTool,
	type QuestionId,
	type Row,
	type ToolResult,
} from "../src/sales";
import { queryDb } from "../src/db";

/**
 * Step 05 sales tools, live against a real Neon test branch.
 *
 * Runs in Node under vitest.live.config.ts — NOT in the Workers
 * isolate. The isolate has no outbound network on this VM (its fetch
 * cannot complete a TLS handshake, even to example.com), so no test
 * inside the isolate can reach Neon, by pg or by HTTPS (see NOTES.md
 * "Test transport, honestly recorded"). These tests call the same tool
 * functions the Worker registers (src/sales.ts), in Node, where the
 * HTTPS transport works. The tool wiring itself (registration,
 * validation, annotations) is covered in-isolate by test/sales.test.ts.
 *
 * Needs TEST_DATABASE_URL on the command line: the pooled connection
 * string of a Neon branch made for the run (the step-05-test branch,
 * deleted after the run) — a transient environment variable, never
 * written to a file. Without it, this file skips and the other tests
 * run as usual. TEST_DATABASE_TRANSPORT selects the transport:
 * "https" (the default here — direct pg TCP is blocked by this VM's
 * egress proxy) or "pg" where direct connections are allowed.
 *
 * The numbers asserted below are the demo company's live values on the
 * test branch (verified 4 Dec 2026): flat revenue 8,604,800 vs
 * normalized 8,588,410 (a 16,390 difference, all of it the three
 * bundle rows), 12 customers, 9 cities, 12 months, 363 orders.
 */

type TestEnv = Parameters<typeof queryDb>[0];

const DEMO_ORG = "demo-stockroom";
const ISO_ORG = "t6-isolation-org";

const testEnv: TestEnv = {
	DATABASE_URL: process.env.TEST_DATABASE_URL ?? "",
	DATABASE_TRANSPORT: process.env.TEST_DATABASE_TRANSPORT ?? "https",
} as unknown as TestEnv;

// Skip the whole file when no test branch was provided.
const liveDescribe = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/** NUMERIC comes back as a string over the HTTPS transport; ints as numbers. */
function num(value: unknown): number {
	return Number(value);
}

function rowsOf<T extends { rows: Row[] }>(result: ToolResult<T>): Row[] {
	return result.structuredContent?.rows ?? [];
}

liveDescribe("step-05 sales tools (live Neon test branch)", () => {
	beforeAll(async () => {
		// A second company with one customer, one product, one order —
		// the cross-org isolation tests below. Idempotent (ON CONFLICT
		// DO NOTHING), so a re-run on the same branch is safe.
		await queryDb(testEnv, `INSERT INTO sales.categories (org_id, category_id, category_name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [ISO_ORG, "ISO-CAT-1", "Isolation Category"]);
		await queryDb(testEnv, `INSERT INTO sales.customers (org_id, customer_id, customer_name, customer_email, customer_city) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [ISO_ORG, "ISO-CUST-1", "Isolation Customer", "iso@example.test", "Isolation City"]);
		await queryDb(testEnv, `INSERT INTO sales.products (org_id, product_id, product_name, category_id, catalog_unit_price) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [ISO_ORG, "ISO-PROD-1", "Isolation Product", "ISO-CAT-1", 100.0]);
		await queryDb(testEnv, `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [ISO_ORG, "ISO-ORD-1", "ISO-CUST-1", "2025-06-15"]);
		await queryDb(testEnv, `INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [ISO_ORG, "ISO-ORD-1", "ISO-PROD-1", 2, 100.0]);
	});

	afterAll(async () => {
		await queryDb(testEnv, `DELETE FROM sales.order_items WHERE org_id = $1`, [ISO_ORG]);
		await queryDb(testEnv, `DELETE FROM sales.orders WHERE org_id = $1`, [ISO_ORG]);
		await queryDb(testEnv, `DELETE FROM sales.products WHERE org_id = $1`, [ISO_ORG]);
		await queryDb(testEnv, `DELETE FROM sales.customers WHERE org_id = $1`, [ISO_ORG]);
		await queryDb(testEnv, `DELETE FROM sales.categories WHERE org_id = $1`, [ISO_ORG]);
	});

	it("describe_schema returns the five normalized tables with their keys", async () => {
		const result = await describeSchemaTool(testEnv);
		expect(result.isError).toBeFalsy();
		const out = result.structuredContent as {
			tables: Array<{
				name: string;
				columns: Array<{ name: string; type: string; nullable: boolean }>;
				primaryKey: string[];
				unique: string[][];
				foreignKeys: Array<{
					columns: string[];
					referencesTable: string;
					referencesColumns: string[];
				}>;
			}>;
		};
		expect(out.tables.map((t) => t.name).sort()).toEqual([
			"categories",
			"customers",
			"order_items",
			"orders",
			"products",
		]);
		// org_id is the first column — and the first key column — of every table.
		for (const table of out.tables) {
			expect(table.columns[0].name).toBe("org_id");
			expect(table.primaryKey[0]).toBe("org_id");
			expect(table.columns.length).toBeGreaterThanOrEqual(3);
		}
		const byName = Object.fromEntries(out.tables.map((t) => [t.name, t]));
		expect(byName.orders.primaryKey).toEqual(["org_id", "order_id"]);
		expect(byName.order_items.primaryKey).toEqual(["org_id", "order_id", "product_id"]);
		expect(
			byName.order_items.foreignKeys.map((fk) => fk.referencesTable).sort(),
		).toEqual(["orders", "products"]);
		expect(
			byName.products.foreignKeys.map((fk) => fk.referencesTable),
		).toEqual(["categories"]);
		expect(byName.customers.unique).toContainEqual(["org_id", "customer_email"]);
	});

	// Each of the ten questions returns rows for the demo company.
	for (const question of Object.keys(BUSINESS_QUESTIONS) as QuestionId[]) {
		it(`answer_business_question: ${question} returns rows`, async () => {
			const result = await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question,
			});
			expect(result.isError).toBeFalsy();
			const rows = rowsOf(result);
			expect(rows.length).toBeGreaterThan(0);
		});
	}

	it("monthly_revenue: 12 months, total 8,588,410", async () => {
		const rows = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "monthly_revenue",
			}),
		);
		expect(rows).toHaveLength(12);
		expect(rows.reduce((sum, r) => sum + num(r.revenue), 0)).toBe(8588410);
		expect(rows[0].month).toBe("2025-01");
		expect(rows[11].month).toBe("2025-12");
	});

	it("top_products honours limit (default 10, limit 5 returns 5)", async () => {
		const def = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "top_products",
			}),
		);
		expect(def).toHaveLength(10);
		const five = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "top_products",
				limit: 5,
			}),
		);
		expect(five).toHaveLength(5);
		expect(five[0].product_name).toBe(def[0].product_name);
	});

	it("best_customers with limit 25 returns all 12 customers", async () => {
		const rows = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "best_customers",
				limit: 25,
			}),
		);
		expect(rows).toHaveLength(12);
		expect(rows[0].customer_name).toBeDefined();
		expect(num(rows[0].total_spent)).toBeGreaterThanOrEqual(num(rows[11].total_spent));
	});

	it("revenue_by_category: 4 categories", async () => {
		const rows = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "revenue_by_category",
			}),
		);
		expect(rows).toHaveLength(4);
		expect(rows.reduce((sum, r) => sum + num(r.revenue), 0)).toBe(8588410);
	});

	it("orders_by_month: 12 months, 363 orders in total", async () => {
		const rows = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "orders_by_month",
			}),
		);
		expect(rows).toHaveLength(12);
		expect(rows.reduce((sum, r) => sum + num(r.order_count), 0)).toBe(363);
	});

	it("average_order_value: one row, 363 orders, total 8,588,410", async () => {
		const rows = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "average_order_value",
			}),
		);
		expect(rows).toHaveLength(1);
		expect(num(rows[0].order_count)).toBe(363);
		expect(num(rows[0].total_revenue)).toBe(8588410);
		expect(num(rows[0].average_order_value)).toBeGreaterThan(23000);
		expect(num(rows[0].average_order_value)).toBeLessThan(24000);
	});

	it("customers_by_city: 9 cities", async () => {
		const rows = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "customers_by_city",
			}),
		);
		expect(rows).toHaveLength(9);
		expect(rows.reduce((sum, r) => sum + num(r.customer_count), 0)).toBe(12);
	});

	it("largest_orders returns 10 rows, biggest first", async () => {
		const rows = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "largest_orders",
			}),
		);
		expect(rows).toHaveLength(10);
		for (let i = 1; i < rows.length; i++) {
			expect(num(rows[i].order_total)).toBeLessThanOrEqual(num(rows[i - 1].order_total));
		}
	});

	it("recent_orders returns 10 rows, newest first", async () => {
		const rows = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "recent_orders",
			}),
		);
		expect(rows).toHaveLength(10);
		for (let i = 1; i < rows.length; i++) {
			// ISO dates compare as strings.
			expect(String(rows[i].order_date) <= String(rows[i - 1].order_date)).toBe(true);
		}
	});

	it("monthly_revenue_growth: 11 rows, starting 2025-02", async () => {
		const rows = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "monthly_revenue_growth",
			}),
		);
		expect(rows).toHaveLength(11);
		expect(rows[0].month).toBe("2025-02");
		for (const row of rows) {
			expect(row.growth_percent).not.toBeNull();
		}
	});

	it("compare_designs monthly_revenue shows the 16,390 flat-vs-normalized gap", async () => {
		const result = await compareDesignsTool(testEnv, DEMO_ORG, {
			question: "monthly_revenue",
		});
		expect(result.isError).toBeFalsy();
		const out = result.structuredContent as {
			flat: { rowCount: number; rows: Row[] };
			normalized: { rowCount: number; rows: Row[] };
			differences: string[];
			anomalies: string[];
		};
		expect(out.flat.rowCount).toBe(12);
		expect(out.normalized.rowCount).toBe(12);
		expect(out.flat.rows.reduce((sum, r) => sum + num(r.revenue), 0)).toBe(8604800);
		expect(out.normalized.rows.reduce((sum, r) => sum + num(r.revenue), 0)).toBe(8588410);
		expect(out.differences.join(" ")).toContain("16,390");
		expect(out.anomalies.length).toBeGreaterThan(0);
	});

	it("compare_designs top_products: flat has 13 products, normalized has 10", async () => {
		const result = await compareDesignsTool(testEnv, DEMO_ORG, {
			question: "top_products",
			limit: 25,
		});
		expect(result.isError).toBeFalsy();
		const out = result.structuredContent as {
			flat: { rowCount: number };
			normalized: { rowCount: number };
			differences: string[];
			anomalies: string[];
		};
		expect(out.flat.rowCount).toBe(13);
		expect(out.normalized.rowCount).toBe(10);
		expect(out.differences.join(" ")).toContain("13 rows");
		expect(out.anomalies.length).toBeGreaterThan(0);
	});

	it("compare_designs best_customers agrees on 12 customers but not on the total", async () => {
		const result = await compareDesignsTool(testEnv, DEMO_ORG, {
			question: "best_customers",
			limit: 25,
		});
		expect(result.isError).toBeFalsy();
		const out = result.structuredContent as {
			flat: { rowCount: number };
			normalized: { rowCount: number };
			differences: string[];
		};
		expect(out.flat.rowCount).toBe(12);
		expect(out.normalized.rowCount).toBe(12);
		expect(out.differences.join(" ")).toContain("16,390");
	});

	it("cross-org isolation: the second org sees only its own rows", async () => {
		const isoMonthly = rowsOf(
			await answerBusinessQuestionTool(testEnv, ISO_ORG, {
				question: "monthly_revenue",
			}),
		);
		expect(isoMonthly).toHaveLength(1);
		expect(isoMonthly[0].month).toBe("2025-06");
		expect(num(isoMonthly[0].revenue)).toBe(200);

		const isoCustomers = rowsOf(
			await answerBusinessQuestionTool(testEnv, ISO_ORG, {
				question: "best_customers",
			}),
		);
		expect(isoCustomers).toHaveLength(1);
		expect(isoCustomers[0].customer_name).toBe("Isolation Customer");

		// And the demo org never sees the isolation org's rows.
		const demoCustomers = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "best_customers",
				limit: 25,
			}),
		);
		expect(demoCustomers).toHaveLength(12);
		expect(
			demoCustomers.map((r) => r.customer_name),
		).not.toContain("Isolation Customer");
		const demoMonthly = rowsOf(
			await answerBusinessQuestionTool(testEnv, DEMO_ORG, {
				question: "monthly_revenue",
			}),
		);
		expect(demoMonthly.reduce((sum, r) => sum + num(r.revenue), 0)).toBe(8588410);
	});
});
