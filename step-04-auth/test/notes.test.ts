/// <reference types="@cloudflare/vitest-plugin/types" />
import type { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import {
	connectAs,
	connectClient,
	createNote,
	makeIdentity,
	mintToken,
	structuredOf,
	textOf,
} from "./helpers";

/**
 * Step 04 notes toolset tests, adapted to auth.
 *
 * Every test connects as a fresh user in a fresh company (see helpers.ts),
 * so each test starts with an empty note store for its user. The carried
 * step 03 coverage stays: tools/list, the full create → get → list →
 * delete lifecycle, every error path, filters, and the 20-way concurrency
 * check. New in step 04: the notes are per-user — one user cannot read,
 * list or delete another user's note — and list_company_members is
 * admin-only.
 */

const clients: Client[] = [];

afterEach(async () => {
	while (clients.length > 0) {
		const client = clients.pop();
		if (client) await client.close();
	}
});

async function freshClient(): Promise<Client> {
	const { client } = await connectAs("member");
	clients.push(client);
	return client;
}

describe("step-04 notes toolset", () => {
	it("lists the five notes tools with their annotations", async () => {
		const client = await freshClient();
		const { tools } = await client.listTools();
		const names = tools.map((t) => t.name).sort();
		expect(names).toEqual([
			"create_note",
			"delete_note",
			"get_note",
			"list_company_members",
			"list_notes",
		]);

		const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
		expect(byName.list_notes.annotations?.readOnlyHint).toBe(true);
		expect(byName.get_note.annotations?.readOnlyHint).toBe(true);
		expect(byName.delete_note.annotations?.destructiveHint).toBe(true);
		expect(byName.create_note.annotations?.readOnlyHint).not.toBe(true);
		expect(byName.list_company_members.annotations?.readOnlyHint).toBe(true);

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
		const client = await freshClient();
		const result = await client.callTool({ name: "list_notes", arguments: {} });
		expect(result.isError).toBeFalsy();
		expect(textOf(result)).toBe("No notes found.");
		expect(structuredOf(result)).toEqual({ notes: [], count: 0 });
	});

	it("create_note saves a note and get_note reads it back", async () => {
		const client = await freshClient();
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
		const client = await freshClient();
		const note = await createNote(client, { title: "Quick note", body: "No customer yet." });
		expect(note.kind).toBe("general");
		expect(note.customer).toBeNull();
	});

	it("get_note for a missing id is a recoverable error", async () => {
		const client = await freshClient();
		const result = await client.callTool({
			name: "get_note",
			arguments: { id: "00000000-0000-0000-0000-000000000000" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("No note with id");
		expect(textOf(result)).toContain("list_notes");
	});

	it("delete_note removes a note and a second get fails", async () => {
		const client = await freshClient();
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
		const client = await freshClient();
		const result = await client.callTool({
			name: "delete_note",
			arguments: { id: "00000000-0000-0000-0000-000000000000" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("nothing was deleted");
	});

	it("list_notes filters by customer and kind, and honours limit", async () => {
		const client = await freshClient();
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
		const client = await freshClient();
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
		const client = await freshClient();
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
		const client = await freshClient();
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

	// --- Per-user scoping (new in step 04) --------------------------------

	it("one user cannot read another user's note", async () => {
		const alice = await connectAs("member");
		clients.push(alice.client);
		const note = await createNote(alice.client, {
			title: "Alice's private note",
			body: "For Alice's eyes only.",
		});

		const bob = await connectAs("member");
		clients.push(bob.client);
		const read = await bob.client.callTool({
			name: "get_note",
			arguments: { id: note.id },
		});
		expect(read.isError).toBe(true);
		expect(textOf(read)).toContain("No note with id");
		// The error must not leak the note's title or body.
		expect(textOf(read)).not.toContain("Alice's private note");
		expect(textOf(read)).not.toContain("For Alice's eyes only.");
	});

	it("list_notes shows only the caller's own notes", async () => {
		const alice = await connectAs("member");
		clients.push(alice.client);
		await createNote(alice.client, { title: "Alice note 1", body: "One." });
		await createNote(alice.client, { title: "Alice note 2", body: "Two." });

		const bob = await connectAs("member");
		clients.push(bob.client);
		await createNote(bob.client, { title: "Bob note", body: "Bob's." });

		const bobList = await bob.client.callTool({ name: "list_notes", arguments: {} });
		expect(structuredOf(bobList).count).toBe(1);
		const notes = structuredOf(bobList).notes as Array<{ title: string }>;
		expect(notes.map((n) => n.title)).toEqual(["Bob note"]);

		const aliceList = await alice.client.callTool({
			name: "list_notes",
			arguments: {},
		});
		expect(structuredOf(aliceList).count).toBe(2);
	});

	it("one user cannot delete another user's note", async () => {
		const alice = await connectAs("member");
		clients.push(alice.client);
		const note = await createNote(alice.client, {
			title: "Alice's note",
			body: "Do not delete.",
		});

		const bob = await connectAs("member");
		clients.push(bob.client);
		const deleted = await bob.client.callTool({
			name: "delete_note",
			arguments: { id: note.id },
		});
		expect(deleted.isError).toBe(true);
		expect(textOf(deleted)).toContain("nothing was deleted");

		// Alice's note is still there.
		const read = await alice.client.callTool({
			name: "get_note",
			arguments: { id: note.id },
		});
		expect(read.isError).toBeFalsy();
	});

	it("two users in the same company still cannot see each other's notes", async () => {
		// Same company, different users: the KV prefix is org AND user,
		// so a colleague's notes stay private.
		const admin = await connectAs("admin");
		clients.push(admin.client);
		const colleague = await makeIdentity("member", admin.identity.orgId);
		const colleagueClient = await connectClient(await mintToken(colleague));
		clients.push(colleagueClient);

		const note = await createNote(admin.client, {
			title: "Admin's note",
			body: "Company admin's private note.",
		});
		const read = await colleagueClient.callTool({
			name: "get_note",
			arguments: { id: note.id },
		});
		expect(read.isError).toBe(true);
	});

	// --- list_company_members (new in step 04) ------------------------------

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
});
