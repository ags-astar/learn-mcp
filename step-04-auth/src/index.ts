import {
	AuthInfo,
	ResourceNotFoundError,
	ResourceTemplate,
} from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { member, organization, user } from "./auth-schema";
import { createAuth, MCP_RESOURCE } from "./auth";
import { consentPage, loginPage, selectOrganizationPage } from "./pages";

// ---------------------------------------------------------------------------
// Notes model
// ---------------------------------------------------------------------------
// A note is one Stockroom account note: something a sales rep recorded about
// a customer ("called Ali at Karachi Foods, wants a price list on Friday").
// Stored in Workers KV under a key that starts with the company and the
// owner, `org:<orgId>:user:<userId>:note:<uuid>` — never in the Worker's
// memory, and never under a shared prefix: Cloudflare may run many copies
// of this Worker, and anything kept in memory can vanish between calls.
// KV is the shared store every copy reads, and the key prefix is what
// keeps one user's notes apart from another's.

function noteKeyPrefix(orgId: string, userId: string): string {
	return `org:${orgId}:user:${userId}:note:`;
}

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
// Who is calling
// ---------------------------------------------------------------------------
// Resolved once per request from the verified access token (never from a
// tool argument): the user id from `sub`, the company from the token's
// `reference_id` claim (the company the user picked on the
// /select-organization page when they connected), and the current role,
// looked up in the membership table on every request — so removing or
// demoting a member takes effect on the very next call.

export interface RequestAuth {
	userId: string;
	orgId: string;
	role: string;
}

const ADMIN_ROLES = new Set(["admin", "owner"]);

function requestAuthFrom(authInfo: AuthInfo | undefined): RequestAuth | null {
	const extra = (authInfo?.extra ?? {}) as Record<string, unknown>;
	const userId = typeof extra.userId === "string" ? extra.userId : undefined;
	const orgId = typeof extra.orgId === "string" ? extra.orgId : undefined;
	const role = typeof extra.role === "string" ? extra.role : undefined;
	if (!userId || !orgId || !role) return null;
	return { userId, orgId, role };
}

// ---------------------------------------------------------------------------
// Prompt arguments — one z.object(...) for the prompt, like the tools.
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
// Input schemas — one z.object(...) per tool.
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

const listCompanyMembersInput = z.object({});

const companyMemberSchema = z.object({
	userId: z.string().describe("The member's user id."),
	name: z.string().describe("The member's name."),
	email: z.string().describe("The member's email."),
	role: z.string().describe("The member's role in the company: admin or member."),
});

const listCompanyMembersOutput = z.object({
	organizationId: z.string().describe("The company whose members were listed."),
	organizationName: z.string().describe("The company's name."),
	members: z.array(companyMemberSchema).describe("The company's members."),
});

// ---------------------------------------------------------------------------
// KV helpers — every access is scoped to one user's key prefix.
// ---------------------------------------------------------------------------

async function readNote(
	kv: KVNamespace,
	prefix: string,
	id: string,
): Promise<Note | null> {
	const raw = await kv.get(`${prefix}${id}`);
	if (raw === null) return null;
	try {
		return noteSchema.parse(JSON.parse(raw));
	} catch {
		return null;
	}
}

async function listOwnNotes(kv: KVNamespace, prefix: string): Promise<Note[]> {
	const notes: Note[] = [];
	let cursor: string | undefined;
	do {
		const page = await kv.list({ prefix, cursor });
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
 * and the caller's resolved identity (user, company, role), never over
 * module state. A request with no resolved identity never reaches here:
 * fetch() rejects it before the handler is built.
 */
function createServer(env: Env, requestAuth: RequestAuth): McpServer {
	const prefix = noteKeyPrefix(requestAuth.orgId, requestAuth.userId);
	const server = new McpServer(
		{ name: "learn-mcp-step-04", version: "0.1.0" },
		{
			instructions:
				"Stockroom account notes for the signed-in sales rep. Use list_notes to find your notes, get_note to read one note, create_note to save a new note about a customer, and delete_note to remove one. Every note is also readable as a resource at note://{id}, and the summarize_notes prompt drafts a summary of your notes. You only ever see your own notes, in your own company. Admins can also use list_company_members to see who belongs to the company.",
		},
	);

	server.registerTool(
		"list_notes",
		{
			description:
				"List your saved account notes, newest first. Use this when someone asks what notes exist, what was said about a customer, or to find a note's id before reading or deleting it.",
			inputSchema: listNotesInput,
			outputSchema: listNotesOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ limit, customer, kind }) => {
			const all = await listOwnNotes(env.NOTES, prefix);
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
				"Read one of your saved account notes by its id. Use this when someone asks for the details of a specific note.",
			inputSchema: getNoteInput,
			outputSchema: getNoteOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ id }) => {
			const note = await readNote(env.NOTES, prefix, id);
			if (note === null) {
				return errorResult(
					`No note with id "${id}". Call list_notes to see your notes, then use the id of the note you want.`,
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
			await env.NOTES.put(`${prefix}${note.id}`, JSON.stringify(note));
			// The list of note resources changed. Announce it with the
			// request context's notify, which ties the notification to this
			// request — the per-request transport silently drops a
			// notification with no related request id, so the bare
			// server.sendResourceListChanged() never reaches the wire.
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
				"Delete one of your saved account notes by its id. Use this when someone asks to remove or delete a note. This cannot be undone.",
			inputSchema: deleteNoteInput,
			outputSchema: deleteNoteOutput,
			annotations: { destructiveHint: true },
		},
		async ({ id }, ctx) => {
			const note = await readNote(env.NOTES, prefix, id);
			if (note === null) {
				return errorResult(
					`No note with id "${id}", so nothing was deleted. Call list_notes to see your notes.`,
				);
			}
			await env.NOTES.delete(`${prefix}${id}`);
			await ctx.mcpReq.notify({ method: "notifications/resources/list_changed" });
			return {
				content: [{ type: "text", text: `Deleted note "${note.title}" (${note.id}).` }],
				structuredContent: { deleted: true, id: note.id, title: note.title },
			};
		},
	);

	server.registerTool(
		"list_company_members",
		{
			description:
				"List the members of your company, with their roles. Admins only: a member who calls this gets a clear error. Use this when someone asks who belongs to the company or who its admins are.",
			inputSchema: listCompanyMembersInput,
			outputSchema: listCompanyMembersOutput,
			annotations: { readOnlyHint: true },
		},
		async () => {
			// Role is re-checked here, not trusted from when the request
			// started: the role was looked up in the membership table for
			// this request, and this is the same request, so the check is
			// current. A member gets a plain 403-style error, not a
			// scope challenge — there is nothing they can grant to fix it.
			if (!ADMIN_ROLES.has(requestAuth.role)) {
				return errorResult(
					`Forbidden: list_company_members needs the admin role in this company, and your role is "${requestAuth.role}". Ask a company admin to list the members.`,
				);
			}
			const db = drizzle(env.AUTH_DB);
			const rows = await db
				.select({
					userId: member.userId,
					name: user.name,
					email: user.email,
					role: member.role,
				})
				.from(member)
				.innerJoin(user, eq(member.userId, user.id))
				.where(eq(member.organizationId, requestAuth.orgId));
			const org = await db
				.select({ name: organization.name })
				.from(organization)
				.where(eq(organization.id, requestAuth.orgId))
				.limit(1);
			const members = rows.map((r) => ({
				userId: r.userId,
				name: r.name,
				email: r.email,
				role: r.role,
			}));
			const orgName = org[0]?.name ?? requestAuth.orgId;
			return {
				content: [
					{
						type: "text",
						text:
							members.length === 0
								? `No members in ${orgName}.`
								: members.map((m) => `- ${m.name} (${m.email}) — ${m.role}`).join("\n"),
					},
				],
				structuredContent: {
					organizationId: requestAuth.orgId,
					organizationName: orgName,
					members,
				},
			};
		},
	);

	// -----------------------------------------------------------------------
	// Resources: your notes are also readable as resources at note://{id}.
	// Only your own notes are listed, and only your own notes can be read:
	// another user's id returns "not found", which also does not reveal
	// whether that note exists.
	// -----------------------------------------------------------------------

	server.registerResource(
		"note",
		new ResourceTemplate("note://{id}", {
			list: async () => {
				const notes = await listOwnNotes(env.NOTES, prefix);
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
				"One of your Stockroom account notes, read by its id. Attach it to the chat when the conversation is about that note.",
			mimeType: "text/plain",
		},
		async (uri, { id }) => {
			const noteId = Array.isArray(id) ? id[0] : id;
			const note = await readNote(env.NOTES, prefix, noteId);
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
	// Prompts: one ready-made way to ask for a summary of your notes.
	// -----------------------------------------------------------------------

	server.registerPrompt(
		"summarize_notes",
		{
			title: "Summarize my notes",
			description:
				"Summarize your saved account notes, optionally only the ones about one customer or of one kind. Pick this when someone asks for a summary of the week's notes.",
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
								? "Summarize my saved account notes. Use the list_notes tool to read them (newest first), and read any note in full with get_note or as a note:// resource when its summary needs the detail. Group the summary by customer, lead with the follow-ups and anything dated this week, and end with the open actions."
								: `Summarize my saved account notes about "${tag}" — match it against the customer or the kind of each note. Use the list_notes tool to read them (newest first, filtered by customer or kind where it fits), and read any note in full with get_note or as a note:// resource when its summary needs the detail. Lead with the follow-ups and anything dated this week, and end with the open actions.`,
					},
				},
			],
		}),
	);

	return server;
}

// ---------------------------------------------------------------------------
// Identity: from the verified token to a user, a company and a role
// ---------------------------------------------------------------------------
// requireMcpAuth verifies the bearer token (signature against the auth
// server's JWKS, issuer, audience, expiry) and hands us the verified JWT
// claims. From them:
//   - user id: the `sub` claim.
//   - company: the `reference_id` claim — the company the user picked on
//     the /select-organization page when they connected. Read from the
//     token, never from a tool argument.
//   - role: looked up in the membership table on every request, so a
//     removal or demotion takes effect on the next call.
// A token with no company, or a user who is not a member of that company,
// is rejected here with a JSON-RPC 403, before any tool runs.

interface TokenClaims {
	sub?: string;
	reference_id?: string;
	azp?: string;
	client_id?: string;
	scope?: string | string[];
	exp?: number;
}

async function resolveIdentity(
	env: Env,
	token: string,
	claims: TokenClaims,
): Promise<{ authInfo: AuthInfo } | { error: Response }> {
	const userId = claims.sub;
	const orgId = claims.reference_id;
	if (!userId || !orgId) {
		return {
			error: jsonRpcError(
				403,
				"No company was chosen for this connection. Sign in again and pick a company on the company step.",
			),
		};
	}
	const db = drizzle(env.AUTH_DB);
	const rows = await db
		.select({ role: member.role })
		.from(member)
		.where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
		.limit(1);
	if (rows.length === 0) {
		return {
			error: jsonRpcError(
				403,
				"You are not a member of the company this connection was made for. Ask a company admin to add you, then sign in again.",
			),
		};
	}
	const scopes =
		typeof claims.scope === "string"
			? claims.scope.split(" ").filter(Boolean)
			: Array.isArray(claims.scope)
				? claims.scope
				: [];
	return {
		authInfo: {
			token,
			clientId: claims.azp ?? claims.client_id ?? "unknown",
			scopes,
			expiresAt: claims.exp,
			resource: new URL(MCP_RESOURCE),
			extra: { userId, orgId, role: rows[0].role },
		},
	};
}

function jsonRpcError(status: number, message: string): Response {
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			error: { code: -32000, message },
			id: null,
		}),
		{ status, headers: { "Content-Type": "application/json" } },
	);
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------
//   /api/auth/*                        Better Auth: sign-in, sign-up,
//                                      sessions, organizations, OAuth
//                                      (/oauth2/*), JWKS, discovery.
//   /.well-known/oauth-protected-resource
//   /mcp/.well-known/oauth-protected-resource
//   /.well-known/oauth-authorization-server[/...]
//                                      Discovery documents, served by the
//                                      auth handler (the mcp plugin owns the
//                                      protected-resource document).
//   /login  /consent  /select-organization
//                                      The OAuth sign-in pages (see pages.ts).
//   /mcp                               The MCP server, behind requireMcpAuth.
//                                      Unauthenticated requests get a JSON-RPC
//                                      401 with the RFC 9728 WWW-Authenticate
//                                      header, so clients can start OAuth.
//   anything else                      404.
// ---------------------------------------------------------------------------

const WELL_KNOWN_PREFIXES = [
	"/.well-known/oauth-protected-resource",
	"/.well-known/oauth-authorization-server",
	"/.well-known/openid-configuration",
];

function isWellKnown(pathname: string): boolean {
	return WELL_KNOWN_PREFIXES.some(
		(p) => pathname === p || pathname.startsWith(`${p}/`),
	);
}

function isAuthPath(pathname: string): boolean {
	return pathname === "/api/auth" || pathname.startsWith("/api/auth/");
}

function htmlResponse(html: string, status = 200): Response {
	return new Response(html, {
		status,
		headers: { "Content-Type": "text/html; charset=utf-8" },
	});
}

// Verify the signed OAuth query on the consent page before rendering it.
// The query holds client_id, scope and (when requested) claims; the check
// keeps only the signed parameters, so the page's own parameters cannot
// break the signature. A changed or expired query fails here.
async function verifiedConsentQuery(
	auth: ReturnType<typeof createAuth>,
	request: Request,
): Promise<URLSearchParams | null> {
	const params = new URL(request.url).searchParams;
	const signed = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
	const query = new URLSearchParams(
		[...params].filter(([key]) => signed.has(key)),
	).toString();
	const { secret } = await auth.$context;
	if (!(await verifyOAuthQueryParams(query, secret))) return null;
	return new URLSearchParams(query);
}

export default {
	async fetch(request: Request, env: Env, _ctx: ExecutionContext) {
		const url = new URL(request.url);
		const pathname = url.pathname;
		const auth = createAuth(env);

		// Better Auth owns its own paths and the discovery documents.
		if (isAuthPath(pathname) || isWellKnown(pathname)) {
			return auth.handler(request);
		}

		if (pathname === "/login") {
			return htmlResponse(loginPage());
		}

		if (pathname === "/select-organization") {
			return htmlResponse(selectOrganizationPage());
		}

		if (pathname === "/consent") {
			const query = await verifiedConsentQuery(auth, request);
			if (query === null) {
				return htmlResponse(
					"<h1>Invalid sign-in request</h1><p>This page was opened with a sign-in request that was changed or has expired. Go back to Claude or ChatGPT and connect the server again.</p>",
					400,
				);
			}
			// Show which client is asking, from the signed query. The call
			// needs the session (the cookie), and throws for unknown clients.
			let clientName = "This app";
			let redirectHost = "";
			try {
				const client = await auth.api.getOAuthClientPublic({
					query: { client_id: query.get("client_id") ?? "" },
					headers: request.headers,
				});
				clientName = client.client_name ?? client.client_id ?? "This app";
				const redirectUri = query.get("redirect_uri") ?? "";
				redirectHost = redirectUri
					? new URL(redirectUri).host || redirectUri
					: "";
			} catch {
				// Unknown client or no session: render the page anyway with
				// the raw client id, and let the consent call fail honestly.
				clientName = query.get("client_id") ?? "This app";
				const redirectUri = query.get("redirect_uri") ?? "";
				redirectHost = redirectUri
					? new URL(redirectUri).host || redirectUri
					: "";
			}
			return htmlResponse(
				consentPage({
					clientName,
					redirectHost,
					scopes: query.get("scope")?.split(" ").filter(Boolean) ?? [],
				}),
			);
		}

		if (pathname === "/mcp") {
			// The MCP handler is built per request: the factory closes over
			// this request's env, and reads the caller's identity from the
			// authInfo the verified token produced. legacy: "reject" accepts
			// only the MCP 2026-07-28 protocol (no 2025-era fallback).
			const mcpHandler = createMcpHandler(
				(ctx) => {
					const requestAuth = requestAuthFrom(ctx.authInfo);
					if (requestAuth === null) {
						// Unreachable in practice: resolveIdentity rejects
						// such a request before the handler is called. The
						// guard stays so a server is never built without an
						// identity even if the wiring changes.
						throw new Error("MCP request without a resolved identity.");
					}
					return createServer(env, requestAuth);
				},
				{ legacy: "reject" },
			);
			const protectedHandler = requireMcpAuth(
				auth,
				async (req, claims) => {
					const resolved = await resolveIdentity(
						env,
						req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? "",
						claims as TokenClaims,
					);
					if ("error" in resolved) return resolved.error;
					return mcpHandler.fetch(req, { authInfo: resolved.authInfo });
				},
				{ resource: MCP_RESOURCE },
			);
			return protectedHandler(request);
		}

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
