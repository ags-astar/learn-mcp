import {
	ResourceNotFoundError,
	ResourceTemplate,
} from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Notes model
// ---------------------------------------------------------------------------
// A note is one Stockroom account note: something a sales rep recorded about
// a customer ("called Ali at Karachi Foods, wants a price list on Friday").
// Stored in Workers KV under the key `note:<uuid>`, never in the Worker's
// memory: Cloudflare may run many copies of this Worker, and anything kept
// in memory can vanish between calls — or live on a different copy from the
// one that answers the next request. KV is the shared store every copy reads.

const NOTE_KEY_PREFIX = "note:";

const noteKind = z
	.enum(["call", "meeting", "follow-up", "general"])
	.describe("What kind of note this is.");

const noteSchema = z.object({
	id: z.string().describe("The note's unique id."),
	title: z.string().describe("The note's short title."),
	body: z.string().describe("The note's full text."),
	kind: noteKind.describe("What kind of note this is."),
	customer: z
		.string()
		.nullable()
		.describe("The customer this note is about, or null when it is not about a customer."),
	created_at: z.string().describe("When the note was created (ISO 8601)."),
	updated_at: z.string().describe("When the note was last changed (ISO 8601)."),
});

type Note = z.infer<typeof noteSchema>;

// The text a note is read as — the same text the get_note tool returns and
// the note:// resource serves, so a note reads the same whichever way it is
// reached.
function noteText(note: Note): string {
	return `${note.title}\n\n${note.body}\n\nKind: ${note.kind} · Customer: ${note.customer ?? "—"} · Created: ${note.created_at}`;
}

// ---------------------------------------------------------------------------
// Prompt arguments — one z.object(...) for the prompt, like the tools.
// Prompt arguments are strings; the model fills them in and the handler
// turns them into the prompt's messages.
// ---------------------------------------------------------------------------

const summarizeNotesArgs = z.object({
	tag: z
		.string()
		.min(1)
		.max(120)
		.describe(
			"Only summarize notes about this customer or of this kind, for example Karachi Foods or follow-up. Omit to summarize all notes.",
		)
		.optional(),
});

// ---------------------------------------------------------------------------
// Input schemas — one z.object(...) per tool. SDK v2 deprecates passing a
// bare shape such as { name: z.string() }, so every schema is wrapped.
// Descriptions are written the way a user talks, because some clients search
// tools by the words in the request and only show the model the matches.
// ---------------------------------------------------------------------------

const listNotesInput = z.object({
	limit: z
		.number()
		.int()
		.min(1)
		.max(50)
		.describe("How many notes to return, newest first. Defaults to 20. Keep it small.")
		.optional(),
	customer: z
		.string()
		.min(1)
		.max(120)
		.describe("Only return notes about this customer, for example Karachi Foods.")
		.optional(),
	kind: noteKind
		.describe("Only return notes of this kind, for example follow-up.")
		.optional(),
});

const listNotesOutput = z.object({
	notes: z.array(noteSchema).describe("The matching notes, newest first."),
	count: z.number().describe("How many notes were returned."),
});

const getNoteInput = z.object({
	id: z
		.string()
		.min(1)
		.max(64)
		.describe("The id of the note to read, as returned by list_notes or create_note."),
});

const getNoteOutput = z.object({
	note: noteSchema.describe("The note that was read."),
});

const createNoteInput = z.object({
	title: z
		.string()
		.min(1)
		.max(120)
		.describe("A short title for the note, for example 'Price list request'."),
	body: z
		.string()
		.min(1)
		.max(2000)
		.describe("The full text of the note, for example what was said and what happens next."),
	kind: noteKind
		.describe("What kind of note this is. Defaults to general when not given.")
		.optional(),
	customer: z
		.string()
		.min(1)
		.max(120)
		.describe("The customer this note is about, for example Karachi Foods.")
		.optional(),
});

const createNoteOutput = z.object({
	note: noteSchema.describe("The note that was saved."),
});

const deleteNoteInput = z.object({
	id: z
		.string()
		.min(1)
		.max(64)
		.describe("The id of the note to delete, as returned by list_notes or create_note."),
});

const deleteNoteOutput = z.object({
	deleted: z.boolean().describe("True when the note was deleted."),
	id: z.string().describe("The id of the note that was deleted."),
	title: z.string().describe("The title of the note that was deleted."),
});

// ---------------------------------------------------------------------------
// KV helpers
// ---------------------------------------------------------------------------

async function readNote(kv: KVNamespace, id: string): Promise<Note | null> {
	const raw = await kv.get(`${NOTE_KEY_PREFIX}${id}`);
	if (raw === null) return null;
	try {
		return noteSchema.parse(JSON.parse(raw));
	} catch {
		return null;
	}
}

async function listAllNotes(kv: KVNamespace): Promise<Note[]> {
	const notes: Note[] = [];
	let cursor: string | undefined;
	do {
		const page = await kv.list({ prefix: NOTE_KEY_PREFIX, cursor });
		for (const key of page.keys) {
			const raw = await kv.get(key.name);
			if (raw === null) continue;
			try {
				notes.push(noteSchema.parse(JSON.parse(raw)));
			} catch {
				// A note written by another version is skipped, not fatal.
			}
		}
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor !== undefined);
	notes.sort((a, b) =>
		a.created_at === b.created_at
			? a.id.localeCompare(b.id)
			: b.created_at.localeCompare(a.created_at),
	);
	return notes;
}

function errorResult(text: string) {
	return {
		content: [{ type: "text" as const, text }],
		isError: true,
	};
}

/**
 * Build a fresh MCP server for one request. The factory runs on every
 * request, so no request state is ever shared between calls — this is what
 * makes the server stateless. The tools close over this request's `env`
 * (the NOTES binding), never over module state.
 */
function createServer(env: Env): McpServer {
	const server = new McpServer(
		{ name: "learn-mcp-step-03", version: "0.1.0" },
		{
			instructions:
				"Stockroom account notes for sales reps. Use list_notes to find notes, get_note to read one note, create_note to save a new note about a customer, and delete_note to remove one. Every note is also readable as a resource at note://{id}, and the summarize_notes prompt drafts a summary of the notes. Notes live in shared storage, so every call sees the same notes.",
		},
	);

	server.registerTool(
		"list_notes",
		{
			description:
				"List the saved account notes, newest first. Use this when someone asks what notes exist, what was said about a customer, or to find a note's id before reading or deleting it.",
			inputSchema: listNotesInput,
			outputSchema: listNotesOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ limit, customer, kind }) => {
			const all = await listAllNotes(env.NOTES);
			const matching = all.filter(
				(note) =>
					(customer === undefined || note.customer === customer) &&
					(kind === undefined || note.kind === kind),
			);
			const notes = matching.slice(0, limit ?? 20);
			const text =
				notes.length === 0
					? "No notes found."
					: notes.map((n) => `- ${n.title} (${n.id})`).join("\n");
			return {
				content: [{ type: "text", text }],
				structuredContent: { notes, count: notes.length },
			};
		},
	);

	server.registerTool(
		"get_note",
		{
			description:
				"Read one saved account note by its id. Use this when someone asks for the details of a specific note.",
			inputSchema: getNoteInput,
			outputSchema: getNoteOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ id }) => {
			const note = await readNote(env.NOTES, id);
			if (note === null) {
				return errorResult(
					`No note with id "${id}". Call list_notes to see the notes that exist, then use the id of the note you want.`,
				);
			}
			return {
				content: [{ type: "text", text: noteText(note) }],
				structuredContent: { note },
			};
		},
	);

	server.registerTool(
		"create_note",
		{
			description:
				"Save a new account note about a customer. Use this when someone asks to record, save, or write down a note — for example after a call or a meeting. Returns the saved note with its id.",
			inputSchema: createNoteInput,
			outputSchema: createNoteOutput,
		},
		async ({ title, body, kind, customer }, ctx) => {
			const now = new Date().toISOString();
			const note: Note = {
				id: crypto.randomUUID(),
				title,
				body,
				kind: kind ?? "general",
				customer: customer ?? null,
				created_at: now,
				updated_at: now,
			};
			await env.NOTES.put(`${NOTE_KEY_PREFIX}${note.id}`, JSON.stringify(note));
			// The list of note resources changed. Announce it with the
			// request context's notify, which ties the notification to this
			// request — the per-request transport silently drops a
			// notification with no related request id, so the bare
			// server.sendResourceListChanged() never reaches the wire.
			// See NOTES.md for why the notification only reaches the client
			// whose request changed the notes, and why that is fine here.
			await ctx.mcpReq.notify({ method: "notifications/resources/list_changed" });
			return {
				content: [{ type: "text", text: `Saved note "${note.title}" (${note.id}).` }],
				structuredContent: { note },
			};
		},
	);

	server.registerTool(
		"delete_note",
		{
			description:
				"Delete a saved account note by its id. Use this when someone asks to remove or delete a note. This cannot be undone.",
			inputSchema: deleteNoteInput,
			outputSchema: deleteNoteOutput,
			annotations: { destructiveHint: true },
		},
		async ({ id }, ctx) => {
			const note = await readNote(env.NOTES, id);
			if (note === null) {
				return errorResult(
					`No note with id "${id}", so nothing was deleted. Call list_notes to see the notes that exist.`,
				);
			}
			await env.NOTES.delete(`${NOTE_KEY_PREFIX}${id}`);
			// The list of note resources changed. Announce it with the
			// request context's notify, tied to this request — same reason
			// as in create_note.
			await ctx.mcpReq.notify({ method: "notifications/resources/list_changed" });
			return {
				content: [{ type: "text", text: `Deleted note "${note.title}" (${note.id}).` }],
				structuredContent: { deleted: true, id: note.id, title: note.title },
			};
		},
	);

	// -----------------------------------------------------------------------
	// Resources: every note is also readable as a resource at note://{id}.
	// The model never picks a resource — the host app or the user attaches
	// it — so a resource is the right shape for "attach this note to the
	// chat", where a tool would leave the choice to the model.
	// -----------------------------------------------------------------------

	server.registerResource(
		"note",
		new ResourceTemplate("note://{id}", {
			// resources/list is built from this callback: one entry per note.
			list: async () => {
				const notes = await listAllNotes(env.NOTES);
				return {
					resources: notes.map((note) => ({
						uri: `note://${note.id}`,
						name: note.title,
						description: `Account note about ${note.customer ?? "no customer"} (${note.kind}).`,
						mimeType: "text/plain",
					})),
				};
			},
		}),
		{
			title: "Account note",
			description:
				"One Stockroom account note, read by its id. Attach it to the chat when the conversation is about that note.",
			mimeType: "text/plain",
		},
		async (uri, { id }) => {
			// A template variable is a string, or a list of strings when the
			// template repeats it; note://{id} has one id, so take the first.
			const noteId = Array.isArray(id) ? id[0] : id;
			const note = await readNote(env.NOTES, noteId);
			if (note === null) {
				throw new ResourceNotFoundError(
					`note://${noteId}`,
					`No note with id "${noteId}".`,
				);
			}
			return {
				contents: [{ uri: uri.href, mimeType: "text/plain", text: noteText(note) }],
			};
		},
	);

	// -----------------------------------------------------------------------
	// Prompts: one ready-made way to ask for a summary. The user picks it
	// (from a slash menu), fills in the optional tag, and the messages land
	// in the conversation. The prompt does nothing itself — it tells the
	// model to use the notes tools and resources.
	// -----------------------------------------------------------------------

	server.registerPrompt(
		"summarize_notes",
		{
			title: "Summarize my notes",
			description:
				"Summarize the saved account notes, optionally only the ones about one customer or of one kind. Pick this when someone asks for a summary of the week's notes.",
			argsSchema: summarizeNotesArgs,
		},
		({ tag }) => ({
			messages: [
				{
					role: "user" as const,
					content: {
						type: "text" as const,
						text:
							tag === undefined
								? "Summarize the saved account notes. Use the list_notes tool to read them (newest first), and read any note in full with get_note or as a note:// resource when its summary needs the detail. Group the summary by customer, lead with the follow-ups and anything dated this week, and end with the open actions."
								: `Summarize the saved account notes about "${tag}" — match it against the customer or the kind of each note. Use the list_notes tool to read them (newest first, filtered by customer or kind where it fits), and read any note in full with get_note or as a note:// resource when its summary needs the detail. Lead with the follow-ups and anything dated this week, and end with the open actions.`,
					},
				},
			],
		}),
	);

	return server;
}

// The factory the MCP handler calls receives no `env` (it gets only the
// request context), so the handler is built inside `fetch`, closing over
// this request's `env`. A new handler — and a new McpServer — is made for
// every request, so nothing is shared between requests and the server stays
// stateless. This is the one deliberate change from step 01's module-level
// handler, and it exists only so the tools can reach the NOTES binding.
// It also bounds the list-changed notification: each handler owns its own
// event bus, so a notification only reaches clients on that same handler —
// see NOTES.md.
const handlerFor = (env: Env) => createMcpHandler(() => createServer(env));

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext) {
		return handlerFor(env)(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
