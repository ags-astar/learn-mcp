/// <reference types="@cloudflare/vitest-plugin/types" />
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * Step 03 notes toolset tests.
 *
 * The Worker stores notes in a Workers KV namespace bound as NOTES. In these
 * tests the Cloudflare Vitest plugin emulates that binding from
 * wrangler.jsonc, so each test file gets a fresh, empty KV — the same code
 * path the live Worker uses, with no network.
 *
 * Covered: tools/list (names, schemas, annotations), the full create → get
 * → list → delete lifecycle, every error path (missing note, invalid input,
 * empty list), filters, and a 20-way concurrency check that each call gets
 * only its own note back.
 */

const clients: Client[] = [];

async function connectClient(): Promise<Client> {
	const client = new Client(
		{ name: "step-03-test", version: "0.1.0" },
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

// The Vitest plugin emulates the NOTES binding in one isolate per test file,
// so notes created by one test are still there for the next. Every test
// starts from an empty store: list everything (limit 50 is the max) and
// delete it before each test runs.
async function clearNotes(): Promise<void> {
	const client = await connectClient();
	try {
		for (let round = 0; round < 5; round++) {
			const result = await client.callTool({ name: "list_notes", arguments: { limit: 50 } });
			const notes = (structuredOf(result).notes as Array<{ id: string }>) ?? [];
			if (notes.length === 0) return;
			for (const note of notes) {
				await client.callTool({ name: "delete_note", arguments: { id: note.id } });
			}
		}
		throw new Error("clearNotes: store did not empty after 5 rounds");
	} finally {
		await client.close();
		clients.splice(clients.indexOf(client), 1);
	}
}

beforeEach(async () => {
	await clearNotes();
});

function textOf(result: { content?: unknown }): string {
	const content = result.content as Array<{ type?: string; text?: string }> | undefined;
	const block = content?.find((c) => c.type === "text");
	return block?.text ?? "";
}

function structuredOf(result: { structuredContent?: unknown }): Record<string, unknown> {
	return (result.structuredContent ?? {}) as Record<string, unknown>;
}

async function createNote(
	client: Client,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const result = await client.callTool({ name: "create_note", arguments: args });
	expect(result.isError).toBeFalsy();
	return structuredOf(result).note as Record<string, unknown>;
}

describe("step-03 notes toolset", () => {
	it("lists the four notes tools with their annotations", async () => {
		const client = await connectClient();
		const { tools } = await client.listTools();
		const names = tools.map((t) => t.name).sort();
		expect(names).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);

		const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
		expect(byName.list_notes.annotations?.readOnlyHint).toBe(true);
		expect(byName.get_note.annotations?.readOnlyHint).toBe(true);
		expect(byName.delete_note.annotations?.destructiveHint).toBe(true);
		expect(byName.create_note.annotations?.readOnlyHint).not.toBe(true);

		// Every tool has a non-empty description the model can decide from.
		for (const tool of tools) {
			expect(tool.description?.length).toBeGreaterThan(20);
		}
		// create_note requires title and body, and constrains kind to an enum.
		expect(byName.create_note.inputSchema).toMatchObject({
			type: "object",
			required: ["title", "body"],
			properties: {
				title: { type: "string", maxLength: 120 },
				kind: { enum: ["call", "meeting", "follow-up", "general"] },
			},
		});
	});

	it("list_notes on an empty store returns no notes", async () => {
		const client = await connectClient();
		const result = await client.callTool({ name: "list_notes", arguments: {} });
		expect(result.isError).toBeFalsy();
		expect(textOf(result)).toBe("No notes found.");
		expect(structuredOf(result)).toEqual({ notes: [], count: 0 });
	});

	it("create_note saves a note and get_note reads it back", async () => {
		const client = await connectClient();
		const note = await createNote(client, {
			title: "Price list request",
			body: "Called Ali at Karachi Foods, wants a price list on Friday.",
			kind: "call",
			customer: "Karachi Foods",
		});
		expect(note.title).toBe("Price list request");
		expect(note.body).toContain("Karachi Foods");
		expect(note.kind).toBe("call");
		expect(note.customer).toBe("Karachi Foods");
		expect(typeof note.id).toBe("string");
		expect((note.id as string).length).toBeGreaterThan(0);

		const read = await client.callTool({ name: "get_note", arguments: { id: note.id } });
		expect(read.isError).toBeFalsy();
		expect(textOf(read)).toContain("Price list request");
		expect(structuredOf(read).note).toEqual(note);
	});

	it("create_note defaults kind to general and customer to null", async () => {
		const client = await connectClient();
		const note = await createNote(client, { title: "Quick note", body: "No customer yet." });
		expect(note.kind).toBe("general");
		expect(note.customer).toBeNull();
	});

	it("get_note for a missing id is a recoverable error", async () => {
		const client = await connectClient();
		const result = await client.callTool({
			name: "get_note",
			arguments: { id: "00000000-0000-0000-0000-000000000000" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("No note with id");
		expect(textOf(result)).toContain("list_notes");
	});

	it("delete_note removes a note and a second get fails", async () => {
		const client = await connectClient();
		const note = await createNote(client, { title: "To delete", body: "Gone soon." });
		const deleted = await client.callTool({
			name: "delete_note",
			arguments: { id: note.id },
		});
		expect(deleted.isError).toBeFalsy();
		expect(structuredOf(deleted)).toEqual({
			deleted: true,
			id: note.id,
			title: "To delete",
		});
		const gone = await client.callTool({ name: "get_note", arguments: { id: note.id } });
		expect(gone.isError).toBe(true);
		expect(textOf(gone)).toContain("No note with id");
	});

	it("delete_note for a missing id is a recoverable error and deletes nothing", async () => {
		const client = await connectClient();
		const result = await client.callTool({
			name: "delete_note",
			arguments: { id: "00000000-0000-0000-0000-000000000000" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("nothing was deleted");
	});

	it("list_notes filters by customer and kind, and honours limit", async () => {
		const client = await connectClient();
		await createNote(client, {
			title: "Karachi call",
			body: "Called Karachi Foods.",
			kind: "call",
			customer: "Karachi Foods",
		});
		await createNote(client, {
			title: "Karachi follow-up",
			body: "Send the price list.",
			kind: "follow-up",
			customer: "Karachi Foods",
		});
		await createNote(client, {
			title: "Lahore meeting",
			body: "Met Lahore Traders.",
			kind: "meeting",
			customer: "Lahore Traders",
		});

		const karachi = await client.callTool({
			name: "list_notes",
			arguments: { customer: "Karachi Foods" },
		});
		expect(structuredOf(karachi).count).toBe(2);

		const followUps = await client.callTool({
			name: "list_notes",
			arguments: { kind: "follow-up" },
		});
		expect(structuredOf(followUps).count).toBe(1);

		const one = await client.callTool({ name: "list_notes", arguments: { limit: 1 } });
		expect(structuredOf(one).count).toBe(1);

		const all = await client.callTool({ name: "list_notes", arguments: {} });
		expect(structuredOf(all).count).toBe(3);
	});

	it("create_note rejects an empty title and an unknown kind", async () => {
		const client = await connectClient();
		for (const bad of [
			{ title: "", body: "No title." },
			{ title: "Bad kind", body: "Kind is not in the enum.", kind: "telegram" },
			{ title: "Bad limit test", body: "x", kind: "call", customer: "" },
		]) {
			let failed = false;
			try {
				const result = await client.callTool({ name: "create_note", arguments: bad });
				failed = result.isError === true;
			} catch {
				// The SDK may surface a schema violation as a thrown error
				// instead of an isError result; either way the call must fail.
				failed = true;
			}
			expect(failed).toBe(true);
		}
		// Nothing from the bad calls was saved.
		const listed = await client.callTool({ name: "list_notes", arguments: {} });
		expect(structuredOf(listed).count).toBe(0);
	});

	it("list_notes rejects a limit of zero", async () => {
		const client = await connectClient();
		let failed = false;
		try {
			const result = await client.callTool({ name: "list_notes", arguments: { limit: 0 } });
			failed = result.isError === true;
		} catch {
			failed = true;
		}
		expect(failed).toBe(true);
	});

	it("20 concurrent creates each return only their own note", async () => {
		const client = await connectClient();
		const titles = Array.from(
			{ length: 20 },
			(_, i) => `Concurrent note ${String(i + 1).padStart(2, "0")}`,
		);
		const results = await Promise.all(
			titles.map((title) => createNote(client, { title, body: `Body for ${title}.` })),
		);
		const ids = new Set<string>();
		results.forEach((note, i) => {
			expect(note.title).toBe(titles[i]);
			expect(typeof note.id).toBe("string");
			ids.add(note.id as string);
			for (const other of titles) {
				if (other !== titles[i]) expect(note.title).not.toContain(other);
			}
		});
		expect(ids.size).toBe(20);
		// limit 50 counts everything: the default limit of 20 would mask leftovers.
		const listed = await client.callTool({ name: "list_notes", arguments: { limit: 50 } });
		expect(structuredOf(listed).count).toBe(20);
	});
});
