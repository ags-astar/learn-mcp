/// <reference types="@cloudflare/vitest-plugin/types" />
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SELF, env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { member, organization, user } from "../src/auth-schema";
import { createAuth, MCP_RESOURCE, OAUTH_ISSUER } from "../src/auth";
import migrationSql from "../migrations/0000_messy_krista_starr.sql?raw";

/**
 * Shared harness for the step 05 tests.
 *
 * The Worker behind /mcp is authenticated, so a test client needs a real
 * access token. The tests mint one the way a real OAuth client would end
 * up with one: a JWT signed by this server's own keypair (the jwt plugin's
 * `signJWT`, server-side only), with the same claims the OAuth flow puts
 * in an access token — `sub` (the user), `reference_id` (the company the
 * user connected as), `azp` (the client, required by requireMcpAuth) and
 * `aud` (the /mcp resource). The keypair is minted into the test D1 on the
 * first signJWT call, and the Worker under test verifies against that same
 * D1, so the token goes through the real verification path (signature,
 * issuer, audience, expiry) on every request.
 *
 * Users and memberships are written straight into the test D1 (the same
 * isolate the Worker under test reads), with a fresh user and company per
 * test — so two tests can never see each other's company data: the sales
 * tools scope every query to the signed-in user's company, and
 * list_company_members only lists the caller's own company.
 */

// Apply the Better Auth schema to the test D1 once per test file. The
// Vitest plugin gives each test file a fresh, empty D1, and the Worker
// under test reads the same one.
let migrated = false;

export async function ensureMigrated(): Promise<void> {
	if (migrated) return;
	const statements = migrationSql
		.split("--> statement-breakpoint")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	for (const statement of statements) {
		// prepare().run(), not exec(): the local D1 emulation's exec()
		// fails on multi-line SQL ("incomplete input" — it reads only the
		// first line), while prepare handles a full statement. Each chunk
		// here is exactly one statement, so prepare is the right call.
		await env.AUTH_DB.prepare(statement).run();
	}
	migrated = true;
}

export interface TestIdentity {
	userId: string;
	orgId: string;
	email: string;
	role: "admin" | "member";
}

let counter = 0;

/** Create a user, a company, and a membership in that company. */
export async function makeIdentity(
	role: "admin" | "member" = "member",
	orgId?: string,
): Promise<TestIdentity> {
	await ensureMigrated();
	const db = drizzle(env.AUTH_DB);
	counter += 1;
	const n = counter;
	const userId = `test-user-${n}-${crypto.randomUUID()}`;
	const email = `test-user-${n}@example.test`;
	const companyId = orgId ?? `test-org-${n}-${crypto.randomUUID()}`;
	await db.insert(user).values({ id: userId, name: `Test User ${n}`, email });
	if (orgId === undefined) {
		await db.insert(organization).values({
			id: companyId,
			name: `Test Company ${n}`,
			slug: `test-company-${n}`,
			createdAt: new Date(),
		});
	}
	await db.insert(member).values({
		id: `test-member-${n}-${crypto.randomUUID()}`,
		organizationId: companyId,
		userId,
		role,
		createdAt: new Date(),
	});
	return { userId, orgId: companyId, email, role };
}

/** Mint a valid access token for an identity, like the OAuth flow would.
 * The iss must be the OAuth issuer (base URL + /api/auth): that is what
 * the real token endpoint puts in an access token, and what
 * requireMcpAuth expects. The jwt plugin's signJWT default (the bare
 * origin) is NOT accepted. */
export async function mintToken(
	identity: TestIdentity,
	overrides: Record<string, unknown> = {},
): Promise<string> {
	const auth = createAuth(env);
	const { token } = await auth.api.signJWT({
		body: {
			payload: {
				sub: identity.userId,
				reference_id: identity.orgId,
				azp: "test-client",
				aud: MCP_RESOURCE,
				iss: OAUTH_ISSUER,
				exp: Math.floor(Date.now() / 1000) + 3600,
				...overrides,
			},
		},
	});
	return token;
}

/** Connect an MCP client to /mcp as an identity (or with no token). */
export async function connectClient(token?: string): Promise<Client> {
	const client = new Client(
		{ name: "step-05-test", version: "0.1.0" },
		{
			capabilities: {},
			// The server rejects the 2025 handshake (legacy: "reject" in
			// index.ts), and the SDK v2.4.0 client defaults to it — its
			// LATEST_PROTOCOL_VERSION is 2025-11-25. Pin the client to
			// the 2026-07-28 revision the server speaks, the same
			// revision Claude and ChatGPT use.
			versionNegotiation: { mode: { pin: "2026-07-28" } },
		},
	);
	const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
		// In-isolate dispatch (SELF.fetch) does not add a Host header, and
		// the SDK v2 handler rejects requests without one (DNS rebinding
		// protection). Real HTTP clients always send Host on the wire, so
		// this is only needed here: build a Request with Host set
		// explicitly, and attach the bearer token when one is given.
		fetch: (url, init) => {
			const request = new Request(url, init);
			request.headers.set("host", "localhost");
			if (token !== undefined) {
				request.headers.set("Authorization", `Bearer ${token}`);
			}
			return SELF.fetch(request);
		},
	});
	await client.connect(transport);
	return client;
}

/** Connect as a fresh user (member by default) and return both. */
export async function connectAs(
	role: "admin" | "member" = "member",
): Promise<{ client: Client; identity: TestIdentity }> {
	const identity = await makeIdentity(role);
	const token = await mintToken(identity);
	const client = await connectClient(token);
	return { client, identity };
}

/** Raw request against the Worker under test (for 401/discovery checks). */
export async function selfFetch(
	path: string,
	init: RequestInit = {},
): Promise<Response> {
	const request = new Request(`http://localhost${path}`, init);
	request.headers.set("host", "localhost");
	return SELF.fetch(request);
}

export function textOf(result: { content?: unknown }): string {
	const content = result.content as Array<{ type?: string; text?: string }> | undefined;
	const block = content?.find((c) => c.type === "text");
	return block?.text ?? "";
}

export function structuredOf(result: {
	structuredContent?: unknown;
}): Record<string, unknown> {
	return (result.structuredContent ?? {}) as Record<string, unknown>;
}

/** Call a sales tool and return its structured content (throws on error). */
export async function callSalesTool(
	client: Client,
	name: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const result = await client.callTool({ name, arguments: args });
	if (result.isError) {
		throw new Error(`${name} failed: ${textOf(result)}`);
	}
	return structuredOf(result);
}
