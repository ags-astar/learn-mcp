import { AuthInfo } from "@modelcontextprotocol/server";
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
// Neon Postgres (src/db.ts): imported so the pg driver ships in the
// bundle and the wiring is real — the sales tools call queryDb(env, ...)
// from the tool handlers in createServer below.
import "./db";
import {
	answerBusinessQuestionTool,
	businessQuestionInput,
	businessQuestionOutput,
	compareDesignsInput,
	compareDesignsOutput,
	compareDesignsTool,
	describeSchemaInput,
	describeSchemaOutput,
	describeSchemaTool,
} from "./sales";

// ---------------------------------------------------------------------------
// Sales data
// ---------------------------------------------------------------------------
// The business data lives in Neon Postgres (see src/sales.ts), not in KV:
// the sales tools read the normalized sales tables, scoped to the
// signed-in user's company (orgId from the verified token, never from
// tool input). There are no KV bindings left in this step.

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
// Input schemas — one z.object(...) per tool.
// ---------------------------------------------------------------------------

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
	const server = new McpServer(
		{ name: "learn-mcp-step-05", version: "0.1.0" },
		{
			instructions:
				"Stockroom sales data for the signed-in user's company. Use describe_schema to see the sales tables, answer_business_question to answer one named business question (monthly revenue, top products, best customers, and the rest), and compare_designs to show how the flat spreadsheet table and the normalized tables answer the same question differently. Every answer is scoped to your company — you only ever see your own company's rows. Admins can also use list_company_members to see who belongs to the company.",
		},
	);

	server.registerTool(
		"describe_schema",
		{
			description:
				"List the five normalized sales tables (customers, categories, products, orders, order_items) with their columns, keys and relationships, so you can explain the design or write the right question. Use this before answer_business_question when you need to know what the tables hold.",
			inputSchema: describeSchemaInput,
			outputSchema: describeSchemaOutput,
			annotations: { readOnlyHint: true },
		},
		async () => describeSchemaTool(env),
	);

	server.registerTool(
		"answer_business_question",
		{
			description:
				"Answer one named business question about your company's sales — monthly revenue, top products, best customers, revenue by category, orders by month, average order value, customers by city, largest orders, most recent orders, or monthly revenue growth. Each question runs a fixed query written by Stockroom, scoped to your company; you only pick the question, never the SQL.",
			inputSchema: businessQuestionInput,
			outputSchema: businessQuestionOutput,
			annotations: { readOnlyHint: true },
		},
		async (args) => answerBusinessQuestionTool(env, requestAuth.orgId, args),
	);

	server.registerTool(
		"compare_designs",
		{
			description:
				"Run one business question against the flat spreadsheet table (staging.flat_sales) and against the normalized tables, and report the differences plus the anomalies the flat design causes. Use it to show why the normalized design exists.",
			inputSchema: compareDesignsInput,
			outputSchema: compareDesignsOutput,
			annotations: { readOnlyHint: true },
		},
		async (args) => compareDesignsTool(env, requestAuth.orgId, args),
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
