/// <reference types="@cloudflare/vitest-plugin/types" />
import type { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { connectAs, createNote } from "./helpers";

/**
 * Step 04 resources and prompts tests, adapted to auth.
 *
 * Same harness as test/notes.test.ts: each test connects as a fresh user
 * in a fresh company, so each test starts with an empty note store for its
 * user. Carried step 03 coverage stays: resources/templates/list,
 * resources/list, resources/read, prompts/list and prompts/get for
 * summarize_notes, the list-changed notification, and concurrent resource
 * reads. New in step 04: resources are scoped to the signed-in user — one
 * user cannot list or read another user's notes.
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

// A notification arrives on the response stream just before its result, so
// it is dispatched by the time callTool resolves — but give the handler one
// event-loop turn before asserting, so a slow dispatch cannot flake.
async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error("waitFor: timed out");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("step-04 resources", () => {
	it("resources/templates/list returns the note://{id} template", async () => {
		const client = await freshClient();
		const { resourceTemplates } = await client.listResourceTemplates();
		expect(resourceTemplates.map((t) => t.uriTemplate)).toContain("note://{id}");
		const template = resourceTemplates.find((t) => t.uriTemplate === "note://{id}");
		expect(template?.name).toBe("note");
	});

	it("resources/list is empty on an empty store, then lists each note", async () => {
		const client = await freshClient();
		const empty = await client.listResources();
		expect(empty.resources).toEqual([]);

		const first = await createNote(client, {
			title: "Price list request",
			body: "Called Ali at Karachi Foods.",
			kind: "call",
			customer: "Karachi Foods",
		});
		const second = await createNote(client, {
			title: "Lahore meeting",
			body: "Met Lahore Traders.",
			kind: "meeting",
			customer: "Lahore Traders",
		});

		const listed = await client.listResources();
		const uris = listed.resources.map((r) => r.uri).sort();
		expect(uris).toEqual([`note://${first.id}`, `note://${second.id}`].sort());
		const byUri = Object.fromEntries(listed.resources.map((r) => [r.uri, r]));
		expect(byUri[`note://${first.id}`].name).toBe("Price list request");
		expect(byUri[`note://${first.id}`].mimeType).toBe("text/plain");
		expect(byUri[`note://${second.id}`].name).toBe("Lahore meeting");
	});

	it("resources/read returns the note text, the same text get_note returns", async () => {
		const client = await freshClient();
		const note = await createNote(client, {
			title: "Price list request",
			body: "Called Ali at Karachi Foods, wants a price list on Friday.",
			kind: "call",
			customer: "Karachi Foods",
		});

		const read = await client.readResource({ uri: `note://${note.id}` });
		expect(read.contents).toHaveLength(1);
		const content = read.contents[0];
		expect(content.uri).toBe(`note://${note.id}`);
		expect(content.mimeType).toBe("text/plain");
		// A resource is text or a blob; this one is text.
		if (!("text" in content)) throw new Error("expected a text resource, got a blob");
		expect(content.text).toContain("Price list request");
		expect(content.text).toContain("Called Ali at Karachi Foods, wants a price list on Friday.");
		expect(content.text).toContain("Karachi Foods");

		const viaTool = await client.callTool({ name: "get_note", arguments: { id: note.id } });
		expect(
			(viaTool.content as Array<{ text?: string }>)[0]?.text,
		).toBe(content.text);
	});

	it("resources/read for a missing note is an error", async () => {
		const client = await freshClient();
		await expect(
			client.readResource({ uri: "note://00000000-0000-0000-0000-000000000000" }),
		).rejects.toThrow(/00000000-0000-0000-0000-000000000000/);
	});

	it("resources/list no longer shows a note after it is deleted", async () => {
		const client = await freshClient();
		const note = await createNote(client, { title: "To delete", body: "Gone soon." });
		const before = await client.listResources();
		expect(before.resources.map((r) => r.uri)).toContain(`note://${note.id}`);
		await client.callTool({ name: "delete_note", arguments: { id: note.id } });
		const after = await client.listResources();
		expect(after.resources.map((r) => r.uri)).not.toContain(`note://${note.id}`);
	});

	it("20 concurrent resource reads of the same note all return its text", async () => {
		const client = await freshClient();
		const note = await createNote(client, {
			title: "Shared note",
			body: "Every read sees the same text.",
		});
		const reads = await Promise.all(
			Array.from({ length: 20 }, () => client.readResource({ uri: `note://${note.id}` })),
		);
		for (const read of reads) {
			expect(read.contents).toHaveLength(1);
			const content = read.contents[0];
			if (!("text" in content)) throw new Error("expected a text resource, got a blob");
			expect(content.text).toContain("Shared note");
			expect(content.text).toContain("Every read sees the same text.");
		}
	});

	it("resources/list shows only the caller's own notes", async () => {
		const alice = await connectAs("member");
		clients.push(alice.client);
		const note = await createNote(alice.client, {
			title: "Alice's note",
			body: "Private.",
		});

		const bob = await connectAs("member");
		clients.push(bob.client);
		const listed = await bob.client.listResources();
		expect(listed.resources.map((r) => r.uri)).not.toContain(`note://${note.id}`);
		expect(listed.resources).toEqual([]);
	});

	it("resources/read of another user's note is an error and leaks nothing", async () => {
		const alice = await connectAs("member");
		clients.push(alice.client);
		const note = await createNote(alice.client, {
			title: "Alice's secret note",
			body: "Secret body.",
		});

		const bob = await connectAs("member");
		clients.push(bob.client);
		await expect(
			bob.client.readResource({ uri: `note://${note.id}` }),
		).rejects.toThrow(new RegExp(note.id as string));
	});
});

describe("step-04 prompts", () => {
	it("prompts/list contains summarize_notes with an optional tag argument", async () => {
		const client = await freshClient();
		const { prompts } = await client.listPrompts();
		expect(prompts.map((p) => p.name)).toContain("summarize_notes");
		const prompt = prompts.find((p) => p.name === "summarize_notes");
		expect(prompt?.description?.length).toBeGreaterThan(20);
		const tag = prompt?.arguments?.find((a) => a.name === "tag");
		expect(tag).toBeDefined();
		expect(tag?.required).toBe(false);
	});

	it("prompts/get without a tag tells the model to use the notes tools and resources", async () => {
		const client = await freshClient();
		const result = await client.getPrompt({ name: "summarize_notes" });
		expect(result.messages).toHaveLength(1);
		const message = result.messages[0];
		expect(message.role).toBe("user");
		const text = (message.content as { text?: string }).text ?? "";
		expect(text).toContain("list_notes");
		expect(text).toContain("get_note");
		expect(text).toContain("note://");
		expect(text).not.toContain("Karachi Foods");
	});

	it("prompts/get with a tag scopes the summary to that tag", async () => {
		const client = await freshClient();
		const result = await client.getPrompt({
			name: "summarize_notes",
			arguments: { tag: "Karachi Foods" },
		});
		expect(result.messages).toHaveLength(1);
		const text = (result.messages[0].content as { text?: string }).text ?? "";
		expect(text).toContain("Karachi Foods");
		expect(text).toContain("list_notes");
	});
});

describe("step-04 list-changed notifications", () => {
	it("create_note and delete_note each send notifications/resources/list_changed to the caller", async () => {
		const client = await freshClient();
		const seen: string[] = [];
		client.setNotificationHandler("notifications/resources/list_changed", () => {
			seen.push("resources/list_changed");
		});

		const note = await createNote(client, { title: "Notify me", body: "Watch for the ping." });
		await waitFor(() => seen.length >= 1);
		expect(seen).toEqual(["resources/list_changed"]);

		// The list already reflects the new note: the notification is a hint
		// to re-list, not the data itself.
		const listed = await client.listResources();
		expect(listed.resources.map((r) => r.uri)).toContain(`note://${note.id}`);

		await client.callTool({ name: "delete_note", arguments: { id: note.id } });
		await waitFor(() => seen.length >= 2);
		expect(seen).toEqual(["resources/list_changed", "resources/list_changed"]);
	});
});
