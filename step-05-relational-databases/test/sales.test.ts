/// <reference types="@cloudflare/vitest-plugin/types" />
import type { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import {
	callSalesTool,
	connectAs,
	makeIdentity,
	structuredOf,
	textOf,
} from "./helpers";

/**
 * Step 05 sales tools tests (in the Workers isolate).
 *
 * These cover the tool wiring — which tools the server lists, their
 * annotations, input validation, and the recoverable errors — without
 * touching Neon: the isolate has no outbound network on this VM (its
 * fetch cannot complete a TLS handshake, even to example.com — see
 * NOTES.md), so any call that needs the database returns a recoverable
 * error here instead of rows. The same tools against a real Neon test
 * branch are covered by test/sales-live.test.ts, which runs in Node
 * under vitest.live.config.ts.
 *
 * The list_company_members tests moved here from test/notes.test.ts:
 * the admin tool is unchanged by the notes removal, so its coverage
 * stays with the tool tests.
 */

const clients: Client[] = [];

afterEach(async () => {
	while (clients.length > 0) {
		const client = clients.pop();
		if (client) await client.close();
	}
});

describe("step-05 sales tools", () => {
	it("tools/list shows the three sales tools plus list_company_members", async () => {
		const { client } = await connectAs("member");
		clients.push(client);
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual([
			"answer_business_question",
			"compare_designs",
			"describe_schema",
			"list_company_members",
		]);
		for (const tool of tools) {
			expect(tool.annotations?.readOnlyHint).toBe(true);
		}
	});

	it("no resources or prompts are listed any more", async () => {
		const { client } = await connectAs("member");
		clients.push(client);
		const { resources } = await client.listResources();
		expect(resources).toEqual([]);
		const { resourceTemplates } = await client.listResourceTemplates();
		expect(resourceTemplates).toEqual([]);
		const { prompts } = await client.listPrompts();
		expect(prompts).toEqual([]);
	});

	it("describe_schema without a database is a recoverable error, not a crash", async () => {
		const { client } = await connectAs("member");
		clients.push(client);
		const result = await client.callTool({ name: "describe_schema", arguments: {} });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Could not read the schema");
	});

	it("answer_business_question rejects an unknown question with a recoverable error", async () => {
		const { client } = await connectAs("member");
		clients.push(client);
		const result = await client.callTool({
			name: "answer_business_question",
			arguments: { question: "total_profit" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Invalid arguments");
	});

	it("answer_business_question rejects a limit of zero and a limit over 25", async () => {
		const { client } = await connectAs("member");
		clients.push(client);
		const zero = await client.callTool({
			name: "answer_business_question",
			arguments: { question: "top_products", limit: 0 },
		});
		expect(zero.isError).toBe(true);
		expect(textOf(zero)).toContain("Invalid arguments");
		const over = await client.callTool({
			name: "answer_business_question",
			arguments: { question: "top_products", limit: 26 },
		});
		expect(over.isError).toBe(true);
		expect(textOf(over)).toContain("Invalid arguments");
	});

	it("compare_designs rejects an unknown question with a recoverable error", async () => {
		const { client } = await connectAs("member");
		clients.push(client);
		const result = await client.callTool({
			name: "compare_designs",
			arguments: { question: "total_profit" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Invalid arguments");
	});

	it("answer_business_question without a database is a recoverable error", async () => {
		const { client } = await connectAs("member");
		clients.push(client);
		const result = await client.callTool({
			name: "answer_business_question",
			arguments: { question: "monthly_revenue" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Could not answer");
	});

	// --- list_company_members (moved from test/notes.test.ts) ---

	it("a member cannot call list_company_members", async () => {
		const { client } = await connectAs("member");
		clients.push(client);
		const result = await client.callTool({
			name: "list_company_members",
			arguments: {},
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Forbidden");
		expect(textOf(result)).toContain("admin");
	});

	it("an admin can list the company's members", async () => {
		const admin = await connectAs("admin");
		clients.push(admin.client);
		// A second member in the same company.
		const colleague = await makeIdentity("member", admin.identity.orgId);
		const result = await admin.client.callTool({
			name: "list_company_members",
			arguments: {},
		});
		expect(result.isError).toBeFalsy();
		const out = structuredOf(result);
		expect(out.organizationId).toBe(admin.identity.orgId);
		const members = out.members as Array<{
			userId: string;
			name: string;
			email: string;
			role: string;
		}>;
		expect(members).toHaveLength(2);
		const byEmail = Object.fromEntries(members.map((m) => [m.email, m]));
		expect(byEmail[admin.identity.email].role).toBe("admin");
		expect(byEmail[colleague.email].role).toBe("member");
		expect(textOf(result)).toContain(admin.identity.email);
	});

	it("list_company_members works through the callSalesTool helper", async () => {
		const admin = await connectAs("admin");
		clients.push(admin.client);
		const out = await callSalesTool(admin.client, "list_company_members", {});
		expect(out.organizationId).toBe(admin.identity.orgId);
	});
});
