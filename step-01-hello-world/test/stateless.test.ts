/// <reference types="@cloudflare/vitest-plugin/types" />
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Statelessness proof (step 01, prompt 5).
 *
 * The Worker creates ONE handler at module level, but the handler calls the
 * factory in src/index.ts on EVERY request, so every request gets a FRESH
 * McpServer with the tools registered anew. Nothing about a request lives in
 * module scope, and nothing is kept in a Worker's memory between requests.
 *
 * What would break if the McpServer were created once at module level
 * instead of inside the factory?
 *
 * - Any state on the server instance would be shared across requests. Today
 *   the tools are pure functions of their input, so a singleton would still
 *   answer correctly — but the moment a tool keeps per-request state (an auth
 *   context, an in-flight elicitation round, a subscription, a counter), one
 *   request's data could leak into another request's response, or two
 *   concurrent requests could race on the same object. The 20-concurrent
 *   test below is written to catch exactly that leak: each response must
 *   contain ONLY its own name.
 * - The handler contract requires a factory: createMcpHandler(factory)
 *   builds one server per request by design, so a module-level server would
 *   also break the per-request auth context (authInfo) and any future
 *   request-scoped feature the bootcamp adds (steps 4+).
 * - A singleton also breaks horizontal scaling in spirit: Cloudflare may run
 *   any copy of the Worker for any request, so correctness must never depend
 *   on what a previous request left behind in memory.
 *
 * The test below fires 20 concurrent tools/call requests with different
 * names through one client and asserts each response carries its own name
 * and no other.
 */

const clients: Client[] = [];

async function connectClient(): Promise<Client> {
	const client = new Client(
		{ name: "step-01-test", version: "0.1.0" },
		{ capabilities: {} },
	);
	const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
		// In-isolate dispatch (SELF.fetch) does not add a Host header, and the
		// SDK v2 handler rejects requests without one (DNS rebinding
		// protection). Real HTTP clients always send Host on the wire, so
		// this is only needed here: build a Request with Host set explicitly.
		fetch: (url, init) => {
			const request = new Request(url, init);
			request.headers.set("host", "localhost");
			return SELF.fetch(request);
		},
	});
	await client.connect(transport);
	clients.push(client);
	return client;
}

afterEach(async () => {
	while (clients.length > 0) {
		const client = clients.pop();
		if (client) await client.close();
	}
});

function textOf(result: { content?: unknown }): string {
	const content = result.content as Array<{ type?: string; text?: string }> | undefined;
	const block = content?.find((c) => c.type === "text");
	return block?.text ?? "";
}

describe("step-01 hello-world server", () => {
	it("lists greet and get_time", async () => {
		const client = await connectClient();
		const { tools } = await client.listTools();
		const names = tools.map((t) => t.name).sort();
		expect(names).toEqual(["get_time", "greet"]);
		const greet = tools.find((t) => t.name === "greet");
		expect(greet?.inputSchema).toMatchObject({
			type: "object",
			properties: { name: { type: "string" } },
			required: ["name"],
		});
	});

	it("greet returns a greeting for the given name", async () => {
		const client = await connectClient();
		const result = await client.callTool({ name: "greet", arguments: { name: "Alice" } });
		expect(textOf(result)).toBe("Hello, Alice!");
		expect(result.structuredContent).toEqual({ greeting: "Hello, Alice!" });
	});

	it("get_time returns the current time in UTC by default", async () => {
		const client = await connectClient();
		const result = await client.callTool({ name: "get_time", arguments: {} });
		expect(result.isError).toBeFalsy();
		expect(textOf(result)).toContain("(UTC)");
		expect(result.structuredContent).toMatchObject({ timezone: "UTC" });
	});

	it("get_time honours an IANA timezone", async () => {
		const client = await connectClient();
		const result = await client.callTool({
			name: "get_time",
			arguments: { timezone: "Asia/Karachi" },
		});
		expect(result.isError).toBeFalsy();
		expect(textOf(result)).toContain("(Asia/Karachi)");
		expect(result.structuredContent).toMatchObject({ timezone: "Asia/Karachi" });
	});

	it("get_time rejects an unknown timezone", async () => {
		const client = await connectClient();
		const result = await client.callTool({
			name: "get_time",
			arguments: { timezone: "Not/AZone" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Unknown timezone: Not/AZone");
	});

	it("20 concurrent greet calls each get their own name", async () => {
		const client = await connectClient();
		const names = Array.from({ length: 20 }, (_, i) => `Person-${String(i + 1).padStart(2, "0")}`);
		const results = await Promise.all(
			names.map((name) => client.callTool({ name: "greet", arguments: { name } })),
		);
		results.forEach((result, i) => {
			const expected = `Hello, ${names[i]}!`;
			expect(textOf(result)).toBe(expected);
			expect(result.structuredContent).toEqual({ greeting: expected });
			// No other name may leak into this response.
			for (const other of names) {
				if (other !== names[i]) expect(textOf(result)).not.toContain(other);
			}
		});
	});
});
