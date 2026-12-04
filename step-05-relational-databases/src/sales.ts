// The read-only sales tools for step 05 (src/index.ts registers them).
//
// Three tools sit on the normalized Neon schema, each scoped to the
// signed-in user's company: the company id comes only from the verified
// token (see src/index.ts, requestAuthFrom), never from tool input.
// Every query below is fixed SQL written by us, with bound parameters
// ($1 = the company, $2 = an optional row limit). The model can never
// run SQL of its own — it only picks which named question to ask.
//
// The same functions are what the live tests call (test/sales-live.test.ts
// runs them in Node against a real Neon test branch), so the Worker and
// the tests exercise the same code. The in-isolate suite
// (test/sales.test.ts) covers the tool wiring; the isolate has no
// outbound network on this VM (see NOTES.md), so it cannot reach Neon.

import { z } from "zod";
import { queryDb } from "./db";

// ---------------------------------------------------------------------------
// The ten named business questions
// ---------------------------------------------------------------------------
// Each entry is one question the model can ask: a fixed normalized
// query (the answer from the 3NF tables), a fixed flat query (the same
// question against staging.flat_sales, for compare_designs), and the
// numeric column whose total compare_designs compares across the two
// designs. Nothing here is built from model input.

export const questionId = z.enum([
	"monthly_revenue",
	"top_products",
	"best_customers",
	"revenue_by_category",
	"orders_by_month",
	"average_order_value",
	"customers_by_city",
	"largest_orders",
	"recent_orders",
	"monthly_revenue_growth",
]);

export type QuestionId = z.infer<typeof questionId>;

interface QuestionDef {
	label: string;
	description: string;
	/** Fixed SQL over the normalized tables. $1 = org_id, $2 = limit (ranked questions only). */
	normalizedSql: string;
	/** Fixed SQL over staging.flat_sales. $1 = limit (ranked questions only). */
	flatSql: string;
	/** The numeric column compare_designs totals on both sides. */
	totalColumn: string;
	/** True when the query takes $2 (normalized) / $1 (flat) as a row limit. */
	takesLimit: boolean;
}

export const BUSINESS_QUESTIONS: Record<QuestionId, QuestionDef> = {
	monthly_revenue: {
		label: "Monthly revenue",
		description: "Total revenue per month in 2025.",
		normalizedSql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
			COUNT(DISTINCT o.order_id) AS order_count,
			SUM(oi.unit_price * oi.quantity) AS revenue
		FROM sales.orders o
		JOIN sales.order_items oi
			ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1
		GROUP BY month
		ORDER BY month`,
		flatSql: `SELECT to_char(order_date, 'YYYY-MM') AS month,
			COUNT(DISTINCT order_id) AS order_count,
			SUM(unit_price * quantity) AS revenue
		FROM staging.flat_sales
		GROUP BY month
		ORDER BY month`,
		totalColumn: "revenue",
		takesLimit: false,
	},
	top_products: {
		label: "Top products by revenue",
		description: "Products ranked by revenue, with units sold.",
		normalizedSql: `SELECT p.product_name, c.category_name,
			SUM(oi.quantity) AS units_sold,
			SUM(oi.unit_price * oi.quantity) AS revenue
		FROM sales.order_items oi
		JOIN sales.products p
			ON p.org_id = oi.org_id AND p.product_id = oi.product_id
		JOIN sales.categories c
			ON c.org_id = p.org_id AND c.category_id = p.category_id
		WHERE oi.org_id = $1
		GROUP BY p.product_name, c.category_name
		ORDER BY revenue DESC
		LIMIT $2`,
		flatSql: `SELECT product_name, product_category AS category_name,
			SUM(quantity) AS units_sold,
			SUM(unit_price * quantity) AS revenue
		FROM staging.flat_sales
		GROUP BY product_name, product_category
		ORDER BY revenue DESC
		LIMIT $1`,
		totalColumn: "revenue",
		takesLimit: true,
	},
	best_customers: {
		label: "Best customers by total spent",
		description: "Customers ranked by how much they spent.",
		normalizedSql: `SELECT cu.customer_name, cu.customer_email, cu.customer_city,
			COUNT(DISTINCT o.order_id) AS order_count,
			SUM(oi.unit_price * oi.quantity) AS total_spent
		FROM sales.customers cu
		JOIN sales.orders o
			ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
		JOIN sales.order_items oi
			ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE cu.org_id = $1
		GROUP BY cu.customer_name, cu.customer_email, cu.customer_city
		ORDER BY total_spent DESC
		LIMIT $2`,
		flatSql: `SELECT customer_name, customer_email, customer_city,
			COUNT(DISTINCT order_id) AS order_count,
			SUM(unit_price * quantity) AS total_spent
		FROM staging.flat_sales
		GROUP BY customer_name, customer_email, customer_city
		ORDER BY total_spent DESC
		LIMIT $1`,
		totalColumn: "total_spent",
		takesLimit: true,
	},
	revenue_by_category: {
		label: "Revenue by category",
		description: "Revenue and order count per product category.",
		normalizedSql: `SELECT c.category_name,
			COUNT(DISTINCT oi.order_id) AS order_count,
			SUM(oi.unit_price * oi.quantity) AS revenue
		FROM sales.order_items oi
		JOIN sales.products p
			ON p.org_id = oi.org_id AND p.product_id = oi.product_id
		JOIN sales.categories c
			ON c.org_id = p.org_id AND c.category_id = p.category_id
		WHERE oi.org_id = $1
		GROUP BY c.category_name
		ORDER BY revenue DESC`,
		flatSql: `SELECT product_category AS category_name,
			COUNT(DISTINCT order_id) AS order_count,
			SUM(unit_price * quantity) AS revenue
		FROM staging.flat_sales
		GROUP BY product_category
		ORDER BY revenue DESC`,
		totalColumn: "revenue",
		takesLimit: false,
	},
	orders_by_month: {
		label: "Orders by month",
		description: "How many orders were placed in each month of 2025.",
		normalizedSql: `SELECT to_char(order_date, 'YYYY-MM') AS month,
			COUNT(*) AS order_count
		FROM sales.orders
		WHERE org_id = $1
		GROUP BY month
		ORDER BY month`,
		flatSql: `SELECT to_char(order_date, 'YYYY-MM') AS month,
			COUNT(DISTINCT order_id) AS order_count
		FROM staging.flat_sales
		GROUP BY month
		ORDER BY month`,
		totalColumn: "order_count",
		takesLimit: false,
	},
	average_order_value: {
		label: "Average order value",
		description: "The average value of one order, with the order count and total revenue.",
		normalizedSql: `SELECT COUNT(*) AS order_count,
			SUM(order_total) AS total_revenue,
			AVG(order_total) AS average_order_value
		FROM (
			SELECT oi.order_id, SUM(oi.unit_price * oi.quantity) AS order_total
			FROM sales.order_items oi
			WHERE oi.org_id = $1
			GROUP BY oi.order_id
		) t`,
		flatSql: `SELECT COUNT(*) AS order_count,
			SUM(order_total) AS total_revenue,
			AVG(order_total) AS average_order_value
		FROM (
			SELECT order_id, SUM(unit_price * quantity) AS order_total
			FROM staging.flat_sales
			GROUP BY order_id
		) t`,
		totalColumn: "total_revenue",
		takesLimit: false,
	},
	customers_by_city: {
		label: "Customers by city",
		description: "Customers and revenue per city.",
		normalizedSql: `SELECT cu.customer_city,
			COUNT(*) AS customer_count,
			COALESCE(SUM(s.spent), 0) AS revenue
		FROM sales.customers cu
		LEFT JOIN (
			SELECT o.customer_id, SUM(oi.unit_price * oi.quantity) AS spent
			FROM sales.orders o
			JOIN sales.order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY o.customer_id
		) s ON s.customer_id = cu.customer_id
		WHERE cu.org_id = $1
		GROUP BY cu.customer_city
		ORDER BY revenue DESC`,
		flatSql: `SELECT customer_city,
			COUNT(DISTINCT customer_email) AS customer_count,
			SUM(unit_price * quantity) AS revenue
		FROM staging.flat_sales
		GROUP BY customer_city
		ORDER BY revenue DESC`,
		totalColumn: "revenue",
		takesLimit: false,
	},
	largest_orders: {
		label: "Largest orders",
		description: "The biggest single orders by value, with the customer and date.",
		normalizedSql: `SELECT o.order_id, o.order_date, cu.customer_name,
			SUM(oi.unit_price * oi.quantity) AS order_total
		FROM sales.orders o
		JOIN sales.customers cu
			ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
		JOIN sales.order_items oi
			ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1
		GROUP BY o.order_id, o.order_date, cu.customer_name
		ORDER BY order_total DESC, o.order_id
		LIMIT $2`,
		flatSql: `SELECT order_id,
			MAX(order_date) AS order_date,
			MAX(customer_name) AS customer_name,
			SUM(unit_price * quantity) AS order_total
		FROM staging.flat_sales
		GROUP BY order_id
		ORDER BY order_total DESC, order_id
		LIMIT $1`,
		totalColumn: "order_total",
		takesLimit: true,
	},
	recent_orders: {
		label: "Most recent orders",
		description: "The latest orders, with the customer and value.",
		normalizedSql: `SELECT o.order_id, o.order_date, cu.customer_name,
			SUM(oi.unit_price * oi.quantity) AS order_total
		FROM sales.orders o
		JOIN sales.customers cu
			ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
		JOIN sales.order_items oi
			ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1
		GROUP BY o.order_id, o.order_date, cu.customer_name
		ORDER BY o.order_date DESC, o.order_id DESC
		LIMIT $2`,
		flatSql: `SELECT order_id,
			MAX(order_date) AS order_date,
			MAX(customer_name) AS customer_name,
			SUM(unit_price * quantity) AS order_total
		FROM staging.flat_sales
		GROUP BY order_id
		ORDER BY order_date DESC, order_id DESC
		LIMIT $1`,
		totalColumn: "order_total",
		takesLimit: true,
	},
	monthly_revenue_growth: {
		label: "Monthly revenue growth",
		description: "Revenue per month with the change from the previous month, in percent.",
		normalizedSql: `WITH monthly AS (
			SELECT to_char(o.order_date, 'YYYY-MM') AS month,
				SUM(oi.unit_price * oi.quantity) AS revenue
			FROM sales.orders o
			JOIN sales.order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY month
		),
		with_prev AS (
			SELECT month, revenue,
				LAG(revenue) OVER (ORDER BY month) AS previous_revenue
			FROM monthly
		)
		SELECT month, revenue, previous_revenue,
			ROUND((revenue - previous_revenue) * 100.0 / previous_revenue, 1) AS growth_percent
		FROM with_prev
		WHERE previous_revenue IS NOT NULL
		ORDER BY month`,
		flatSql: `WITH monthly AS (
			SELECT to_char(order_date, 'YYYY-MM') AS month,
				SUM(unit_price * quantity) AS revenue
			FROM staging.flat_sales
			GROUP BY month
		),
		with_prev AS (
			SELECT month, revenue,
				LAG(revenue) OVER (ORDER BY month) AS previous_revenue
			FROM monthly
		)
		SELECT month, revenue, previous_revenue,
			ROUND((revenue - previous_revenue) * 100.0 / previous_revenue, 1) AS growth_percent
		FROM with_prev
		WHERE previous_revenue IS NOT NULL
		ORDER BY month`,
		totalColumn: "revenue",
		takesLimit: false,
	},
};

// The anomalies the flat design causes, per question. Fixed text written
// by us (not by the model): each one names the anomaly the live demo in
// scripts/anomalies.sql shows, and how it distorts this question's
// answer.
const QUESTION_ANOMALIES: Record<QuestionId, string[]> = {
	monthly_revenue: [
		"The flat table treats each bundle total as a per-unit price and multiplies it by the quantity — ORD-9001's Rs 2,150 bundle counted twice (Rs 4,300) and ORD-9003's Rs 7,120 counted three times (Rs 21,360) — so flat revenue is overstated by Rs 16,390 (March by Rs 2,150, November by Rs 14,240).",
		"A partial update to one line's price changes the month's revenue, and nothing in the flat table says which price is right.",
	],
	top_products: [
		"In the flat table the three bundled cells are three extra 'products' (for example 'A4 Paper Ream 80gsm; Ballpoint Pens (Box of 50); Spiral Notebook A5 (Pack of 6)'), so the top-products list contains products that do not exist.",
		"A product renamed on one line only splits into two products in the flat answer; the normalized products table holds one name per product.",
	],
	best_customers: [
		"A customer's city and name are repeated on every line, so a partial update can split one customer into two — the flat query groups by name, email and city, so 'Lahore Traders' in two cities would appear as two customers.",
	],
	revenue_by_category: [
		"Category is repeated on every line, so a typo ('Stationery' vs 'stationery') would split one category into two rows in the flat answer; the normalized categories table holds each category once.",
	],
	orders_by_month: [
		"The flat table has no primary key, so the same order line entered twice is counted twice; the normalized orders table keys each order once.",
	],
	average_order_value: [
		"The flat average counts the three bundle totals as single order totals, so the average is pulled by values that are not any one order's value.",
	],
	customers_by_city: [
		"One customer in two cities (after a partial update) is counted in both cities in the flat answer; the normalized customers table holds exactly one city per customer.",
	],
	largest_orders: [
		"The largest flat 'orders' include the bundle rows, whose totals are bundle totals multiplied by quantity — ORD-9003 shows Rs 21,360 (Rs 7,120 counted three times), not the order's real Rs 7,120.",
	],
	recent_orders: [
		"Recent flat rows mix per-product lines and bundle totals, so the values are not comparable; normalized order totals are always one order's lines.",
	],
	monthly_revenue_growth: [
		"A single partial price update changes a month's revenue and therefore the growth rate, with no way to tell which rows carry the old price.",
	],
};

// ---------------------------------------------------------------------------
// Row values
// ---------------------------------------------------------------------------
// pg returns NUMERIC as a string, integers as numbers and DATE as a Date;
// the HTTPS driver returns the same shapes as JSON values. Structured
// content must be plain JSON, so Dates become ISO date strings
// (midnight UTC dates are just the date) and everything else passes
// through unchanged.

export type RowValue = string | number | boolean | null;
export type Row = Record<string, RowValue>;

function normalizeValue(value: unknown): RowValue {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) {
		const iso = value.toISOString();
		return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
	}
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return value;
	}
	return String(value);
}

export function normalizeRow(row: Record<string, unknown>): Row {
	const out: Row = {};
	for (const [key, value] of Object.entries(row)) {
		out[key] = normalizeValue(value);
	}
	return out;
}

function formatRows(rows: Row[]): string {
	if (rows.length === 0) return "No rows.";
	return rows
		.map((row) =>
			Object.entries(row)
				.map(([key, value]) => `${key}: ${value ?? "—"}`)
				.join(" · "),
		)
		.join("\n");
}

// Thousands separators for the comparison text (Rs amounts).
function fmt(n: number): string {
	return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function sumColumn(rows: Row[], column: string): number | null {
	let total = 0;
	let seen = false;
	for (const row of rows) {
		const value = row[column];
		if (typeof value === "number") {
			total += value;
			seen = true;
		} else if (typeof value === "string" && value.trim() !== "" && !Number.isNaN(Number(value))) {
			total += Number(value);
			seen = true;
		}
	}
	return seen ? total : null;
}

// ---------------------------------------------------------------------------
// Input / output schemas — one z.object(...) per tool.
// ---------------------------------------------------------------------------

export const describeSchemaInput = z.object({});

const columnSchema = z.object({
	name: z.string().describe("The column's name."),
	type: z.string().describe("The column's Postgres data type."),
	nullable: z.boolean().describe("True when the column may be NULL."),
});

const tableSchema = z.object({
	name: z.string().describe("The table's name."),
	comment: z
		.string()
		.nullable()
		.describe("The design note stored on the table, or null when it has none."),
	columns: z.array(columnSchema).describe("The table's columns, in order."),
	primaryKey: z.array(z.string()).describe("The primary key columns, in order."),
	unique: z
		.array(z.array(z.string()))
		.describe("Each UNIQUE constraint, as its columns in order."),
	foreignKeys: z
		.array(
			z.object({
				columns: z.array(z.string()).describe("The columns of this table in the key."),
				referencesTable: z.string().describe("The table the key points at."),
				referencesColumns: z
					.array(z.string())
					.describe("The columns of the referenced table, in order."),
			}),
		)
		.describe("The table's foreign keys."),
});

export const describeSchemaOutput = z.object({
	tables: z.array(tableSchema).describe("The five normalized sales tables."),
});

export const businessQuestionInput = z.object({
	question: questionId.describe(
		"Which business question to answer. Pick the one that matches what was asked — monthly_revenue for revenue over time, top_products for the best-selling products, best_customers for the biggest spenders, revenue_by_category for category totals, orders_by_month for order counts, average_order_value for the typical order size, customers_by_city for where customers are, largest_orders for the biggest single orders, recent_orders for the latest orders, monthly_revenue_growth for month-on-month change.",
	),
	limit: z
		.number()
		.int()
		.min(1)
		.max(25)
		.describe(
			"How many rows to return for ranked questions (top_products, best_customers, largest_orders, recent_orders). Defaults to 10. Ignored by the other questions.",
		)
		.optional(),
});

const rowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));

export const businessQuestionOutput = z.object({
	question: z.string().describe("The question that was answered."),
	label: z.string().describe("The question's human-readable name."),
	rows: z.array(rowSchema).describe("The answer's rows."),
	rowCount: z.number().describe("How many rows were returned."),
});

export const compareDesignsInput = businessQuestionInput;

export const compareDesignsOutput = z.object({
	question: z.string().describe("The question that was run on both designs."),
	label: z.string().describe("The question's human-readable name."),
	flat: z
		.object({
			rowCount: z.number().describe("How many rows the flat table returned."),
			rows: z.array(rowSchema).describe("The flat table's answer rows."),
		})
		.describe("The answer from staging.flat_sales."),
	normalized: z
		.object({
			rowCount: z.number().describe("How many rows the normalized tables returned."),
			rows: z.array(rowSchema).describe("The normalized tables' answer rows."),
		})
		.describe("The answer from the normalized tables."),
	differences: z
		.array(z.string())
		.describe("The measured differences between the two answers (row counts and totals)."),
	anomalies: z
		.array(z.string())
		.describe("The anomalies the flat design causes for this question."),
});

// ---------------------------------------------------------------------------
// Tool implementations — also called directly by the live tests.
// Each returns the MCP result shape ({ content, structuredContent } or
// an isError result), so the tool registration in index.ts is a thin
// wrapper and the tests exercise the same code the Worker runs.
// The result is one object type (ToolResult), not a union: the error
// variant has no structuredContent and the success variant has no
// isError, so callers can read either property without narrowing.
// ---------------------------------------------------------------------------

export type ToolResult<Structured> = {
	content: { type: "text"; text: string }[];
	structuredContent?: Structured;
	isError?: boolean;
};

export type DescribeSchemaResult = z.infer<typeof describeSchemaOutput>;
export type BusinessQuestionResult = z.infer<typeof businessQuestionOutput>;
export type CompareDesignsResult = z.infer<typeof compareDesignsOutput>;

function errorResult(text: string): ToolResult<never> {
	return {
		content: [{ type: "text" as const, text }],
		isError: true,
	};
}

// The five normalized tables. sales.lines_1nf is the 1NF intermediate
// stage, not the final design, so describe_schema does not list it —
// it is documented in NOTES.md, and compare_designs covers the flat
// table.
const NORMALIZED_TABLES = ["categories", "customers", "products", "orders", "order_items"];

export async function describeSchemaTool(
	env: Env,
): Promise<ToolResult<DescribeSchemaResult>> {
	try {
		const columns = await queryDb<{
			table_name: string;
			column_name: string;
			data_type: string;
			is_nullable: string;
		}>(
			env,
			`SELECT table_name, column_name, data_type, is_nullable
			FROM information_schema.columns
			WHERE table_schema = 'sales'
				AND table_name = ANY($1)
			ORDER BY table_name, ordinal_position`,
			[NORMALIZED_TABLES],
		);
		const comments = await queryDb<{ table_name: string; comment: string | null }>(
			env,
			`SELECT c.relname AS table_name, obj_description(c.oid) AS comment
			FROM pg_class c
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = 'sales' AND c.relkind = 'r'`,
		);
		const constraints = await queryDb<{
			table_name: string;
			constraint_name: string;
			constraint_type: string;
			column_name: string;
			ref_table: string | null;
			ref_column: string | null;
		}>(
			env,
			// One row per constrained column, with the referenced column
			// paired by position inside the key (unnest WITH ORDINALITY).
			// The information_schema join for this (table_constraints +
			// key_column_usage + constraint_column_usage) multiplies rows:
			// a two-column key joins to four rows, so keys came back
			// duplicated and foreign keys mis-paired. pg_constraint
			// gives each column exactly once. contype: p = primary key,
			// u = unique, f = foreign key.
			`SELECT c.relname AS table_name, con.conname AS constraint_name,
				con.contype AS constraint_type,
				a.attname AS column_name,
				fc.relname AS ref_table, fa.attname AS ref_column
			FROM pg_constraint con
			JOIN pg_class c ON c.oid = con.conrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			LEFT JOIN pg_class fc ON fc.oid = con.confrelid
			JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
			JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
			LEFT JOIN LATERAL unnest(con.confkey) WITH ORDINALITY AS rk(attnum, ord) ON rk.ord = k.ord
			LEFT JOIN pg_attribute fa ON fa.attrelid = fc.oid AND fa.attnum = rk.attnum
			WHERE n.nspname = 'sales'
				AND c.relname = ANY($1)
				AND con.contype IN ('p', 'u', 'f')
			ORDER BY c.relname, con.conname, k.ord`,
			[NORMALIZED_TABLES],
		);
		const commentByTable = new Map(comments.map((c) => [c.table_name, c.comment]));
		const tables = NORMALIZED_TABLES.map((name) => {
			const cols = columns
				.filter((c) => c.table_name === name)
				.map((c) => ({
					name: c.column_name,
					type: c.data_type,
					nullable: c.is_nullable === "YES",
				}));
			const pk: string[] = [];
			const unique: string[][] = [];
			const uniqueByName = new Map<string, string[]>();
			const fkByName = new Map<
				string,
				{ columns: string[]; referencesTable: string; referencesColumns: string[] }
			>();
			for (const con of constraints.filter((c) => c.table_name === name)) {
				// One information_schema row per column, so multi-column
				// constraints are grouped by constraint name.
				if (con.constraint_type === "p") {
					pk.push(con.column_name);
				} else if (con.constraint_type === "u") {
					const list = uniqueByName.get(con.constraint_name) ?? [];
					list.push(con.column_name);
					uniqueByName.set(con.constraint_name, list);
				} else if (con.constraint_type === "f") {
					const entry = fkByName.get(con.constraint_name) ?? {
						columns: [],
						referencesTable: con.ref_table ?? "",
						referencesColumns: [],
					};
					entry.columns.push(con.column_name);
					if (con.ref_column !== null) entry.referencesColumns.push(con.ref_column);
					fkByName.set(con.constraint_name, entry);
				}
			}
			// Each group is one constraint.
			for (const list of uniqueByName.values()) unique.push(list);
			return {
				name,
				comment: commentByTable.get(name) ?? null,
				columns: cols,
				primaryKey: pk,
				unique,
				foreignKeys: [...fkByName.values()],
			};
		});
		const text = tables
			.map(
				(t) =>
					`${t.name} (PK: ${t.primaryKey.join(", ") || "—"}): ` +
					t.columns.map((c) => `${c.name} ${c.type}`).join(", "),
			)
			.join("\n");
		return {
			content: [{ type: "text" as const, text }],
			structuredContent: { tables },
		};
	} catch (err) {
		return errorResult(`Could not read the schema: ${(err as Error).message ?? err}`);
	}
}

export async function answerBusinessQuestionTool(
	env: Env,
	orgId: string,
	args: { question: QuestionId; limit?: number },
): Promise<ToolResult<BusinessQuestionResult>> {
	const def = BUSINESS_QUESTIONS[args.question];
	try {
		const params: unknown[] = [orgId];
		if (def.takesLimit) params.push(args.limit ?? 10);
		const raw = await queryDb<Record<string, unknown>>(env, def.normalizedSql, params);
		const rows = raw.map(normalizeRow);
		return {
			content: [
				{
					type: "text" as const,
					text:
						rows.length === 0
							? `${def.label}: no rows for your company.`
							: `${def.label}:\n${formatRows(rows)}`,
				},
			],
			structuredContent: { question: args.question, label: def.label, rows, rowCount: rows.length },
		};
	} catch (err) {
		return errorResult(`Could not answer "${def.label}": ${(err as Error).message ?? err}`);
	}
}

export async function compareDesignsTool(
	env: Env,
	orgId: string,
	args: { question: QuestionId; limit?: number },
): Promise<ToolResult<CompareDesignsResult>> {
	const def = BUSINESS_QUESTIONS[args.question];
	try {
		const flatParams: unknown[] = def.takesLimit ? [args.limit ?? 10] : [];
		const flatRaw = await queryDb<Record<string, unknown>>(env, def.flatSql, flatParams);
		const flatRows = flatRaw.map(normalizeRow);
		const normParams: unknown[] = [orgId];
		if (def.takesLimit) normParams.push(args.limit ?? 10);
		const normRaw = await queryDb<Record<string, unknown>>(env, def.normalizedSql, normParams);
		const normRows = normRaw.map(normalizeRow);

		const differences: string[] = [];
		if (flatRows.length !== normRows.length) {
			differences.push(
				`Row count: the flat table returns ${flatRows.length} rows, the normalized tables return ${normRows.length}.`,
			);
		} else {
			differences.push(
				`Row count: both designs return ${flatRows.length} rows for this question.`,
			);
		}
		const flatTotal = sumColumn(flatRows, def.totalColumn);
		const normTotal = sumColumn(normRows, def.totalColumn);
		if (flatTotal !== null && normTotal !== null) {
			if (flatTotal === normTotal) {
				differences.push(
					`Total ${def.totalColumn}: both designs agree at ${fmt(flatTotal)}.`,
				);
			} else {
				differences.push(
					`Total ${def.totalColumn}: flat ${fmt(flatTotal)} vs normalized ${fmt(normTotal)} — a difference of ${fmt(Math.abs(flatTotal - normTotal))}.`,
				);
			}
		}
		const text =
			`${def.label} — flat vs normalized:\n` +
			`Flat (${flatRows.length} rows):\n${formatRows(flatRows)}\n` +
			`Normalized (${normRows.length} rows):\n${formatRows(normRows)}\n` +
			differences.join("\n") +
			`\nAnomalies in the flat design:\n` +
			QUESTION_ANOMALIES[args.question].map((a) => `- ${a}`).join("\n");
		return {
			content: [{ type: "text" as const, text }],
			structuredContent: {
				question: args.question,
				label: def.label,
				flat: { rowCount: flatRows.length, rows: flatRows },
				normalized: { rowCount: normRows.length, rows: normRows },
				differences,
				anomalies: QUESTION_ANOMALIES[args.question],
			},
		};
	} catch (err) {
		return errorResult(`Could not compare the designs for "${def.label}": ${(err as Error).message ?? err}`);
	}
}
