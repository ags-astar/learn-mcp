/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { member, organization } from "../src/auth-schema";
import { createAuth, MCP_RESOURCE, OAUTH_ISSUER } from "../src/auth";
import { fetchClientMetadataResource } from "../src/cimd-fetch";
import { connectAs, connectClient, makeIdentity, mintToken, selfFetch } from "./helpers";

/**
 * Step 04 auth tests.
 *
 * Covered: the unauthenticated /mcp path (401 with RFC 9728 discovery
 * info), the OAuth discovery endpoints (protected-resource metadata,
 * authorization-server metadata, JWKS), token rejection (bad signature,
 * wrong audience, expired, missing azp), identity resolution (no company,
 * not a member), the sign-up hook (personal company created), the sign-in
 * pages, and the CIMD fetcher's redirect rules (unit tests with a stubbed
 * fetch — the fetcher is pure Workers code, not Better Auth).
 *
 * The full OAuth code flow (authorize → sign in → pick a company →
 * consent → code → token) is Better Auth's code, not this step's, and it
 * needs a browser: it is verified by hand from claude.ai / ChatGPT (see
 * NOTES.md) rather than faked here. What is tested here is everything
 * around it that this step owns.
 */

const clients: Client[] = [];

afterEach(async () => {
	while (clients.length > 0) {
		const client = clients.pop();
		if (client) await client.close();
	}
	vi.unstubAllGlobals();
});

/** Mint a token with an exact payload (for the rejection cases). The iss
 * defaults to the OAuth issuer, like a real access token carries. */
async function mintRawToken(payload: Record<string, unknown>): Promise<string> {
	const auth = createAuth(env);
	const { token } = await auth.api.signJWT({
		body: { payload: { iss: OAUTH_ISSUER, ...payload } },
	});
	return token;
}

function mcpRequest(
	token?: string,
	body?: unknown,
	extraHeaders: Record<string, string> = {},
): Promise<Response> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		// The 2026-07-28 revision requires this header on every request,
		// matching the version the _meta envelope names.
		"MCP-Protocol-Version": "2026-07-28",
		...extraHeaders,
	};
	if (token !== undefined) headers.Authorization = `Bearer ${token}`;
	return selfFetch("/mcp", {
		method: "POST",
		headers,
		body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
	});
}

const INITIALIZE = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: {
		protocolVersion: "2026-07-28",
		capabilities: {},
		clientInfo: { name: "step-05-relational-databases-test", version: "0.1.0" },
	},
};

describe("step-05 unauthenticated /mcp", () => {
	it("POST /mcp without a token returns 401 with discovery info", async () => {
		const res = await mcpRequest(undefined, INITIALIZE);
		expect(res.status).toBe(401);
		const wwwAuth = res.headers.get("WWW-Authenticate") ?? "";
		expect(wwwAuth).toContain("Bearer");
		expect(wwwAuth).toContain("resource_metadata");
		expect(wwwAuth).toContain("oauth-protected-resource");
		const body = (await res.json()) as {
			jsonrpc: string;
			error: { code: number; message: string };
		};
		expect(body.jsonrpc).toBe("2.0");
		expect(body.error.code).toBe(-32000);
	});

	it("GET /mcp without a token also returns 401, not 405", async () => {
		const res = await selfFetch("/mcp");
		expect(res.status).toBe(401);
		expect(res.headers.get("WWW-Authenticate") ?? "").toContain("resource_metadata");
	});

	it("a request with a bad token is rejected with 401", async () => {
		const { identity } = await (async () => {
			const made = await makeIdentity("member");
			return { identity: made };
		})();
		const good = await mintToken(identity);
		// Corrupt one character of the payload (the middle segment): the
		// signature no longer matches.
		const parts = good.split(".");
		const payload = parts[1];
		const corrupted = `${parts[0]}.${payload.slice(0, -1)}${payload.slice(-1) === "A" ? "B" : "A"}.${parts[2]}`;
		const res = await mcpRequest(corrupted, INITIALIZE);
		expect(res.status).toBe(401);
	});

	it("a token for the wrong audience is rejected with 401", async () => {
		const identity = await makeIdentity("member");
		const token = await mintRawToken({
			sub: identity.userId,
			reference_id: identity.orgId,
			azp: "test-client",
			aud: "https://wrong.example/mcp",
			exp: Math.floor(Date.now() / 1000) + 3600,
		});
		const res = await mcpRequest(token, INITIALIZE);
		expect(res.status).toBe(401);
	});

	it("an expired token is rejected with 401", async () => {
		const identity = await makeIdentity("member");
		const token = await mintRawToken({
			sub: identity.userId,
			reference_id: identity.orgId,
			azp: "test-client",
			aud: MCP_RESOURCE,
			exp: Math.floor(Date.now() / 1000) - 60,
		});
		const res = await mcpRequest(token, INITIALIZE);
		expect(res.status).toBe(401);
	});

	it("a token without the azp claim is rejected with 401", async () => {
		const identity = await makeIdentity("member");
		const token = await mintRawToken({
			sub: identity.userId,
			reference_id: identity.orgId,
			aud: MCP_RESOURCE,
			exp: Math.floor(Date.now() / 1000) + 3600,
		});
		const res = await mcpRequest(token, INITIALIZE);
		expect(res.status).toBe(401);
	});
});

describe("step-05 identity resolution", () => {
	it("a token with no company is rejected with a JSON-RPC 403", async () => {
		const identity = await makeIdentity("member");
		const token = await mintRawToken({
			sub: identity.userId,
			azp: "test-client",
			aud: MCP_RESOURCE,
			exp: Math.floor(Date.now() / 1000) + 3600,
		});
		const res = await mcpRequest(token, INITIALIZE);
		expect(res.status).toBe(403);
		const body = (await res.json()) as { error: { message: string } };
		expect(body.error.message).toContain("company");
	});

	it("a token for a company the user is not a member of is rejected with 403", async () => {
		const identity = await makeIdentity("member");
		const otherOrg = await makeIdentity("member");
		const token = await mintRawToken({
			sub: identity.userId,
			reference_id: otherOrg.orgId,
			azp: "test-client",
			aud: MCP_RESOURCE,
			exp: Math.floor(Date.now() / 1000) + 3600,
		});
		const res = await mcpRequest(token, INITIALIZE);
		expect(res.status).toBe(403);
		const body = (await res.json()) as { error: { message: string } };
		expect(body.error.message).toContain("not a member");
	});

	it("a valid token reaches the server: tools/list shows the tools", async () => {
		const { client } = await connectAs("member");
		clients.push(client);
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual([
			"answer_business_question",
			"compare_designs",
			"describe_schema",
			"list_company_members",
		]);
	});
});

describe("step-05 discovery endpoints", () => {
	it("GET /.well-known/oauth-protected-resource names the resource and the auth server", async () => {
		const res = await selfFetch("/.well-known/oauth-protected-resource");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			resource: string;
			authorization_servers: string[];
		};
		expect(body.resource).toBe(MCP_RESOURCE);
		expect(body.authorization_servers).toContain(OAUTH_ISSUER);
	});

	it("GET /.well-known/oauth-protected-resource/mcp answers too (RFC 9728 resource path)", async () => {
		// For a resource at /mcp, the metadata URL is the well-known path
		// with the resource path appended — that is the URL the 401
		// challenge advertises. /mcp/.well-known/... is not a route.
		const res = await selfFetch("/.well-known/oauth-protected-resource/mcp");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { resource: string };
		expect(body.resource).toBe(MCP_RESOURCE);
	});

	it("GET /api/auth/.well-known/oauth-authorization-server describes the auth server", async () => {
		const res = await selfFetch("/api/auth/.well-known/oauth-authorization-server");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			issuer: string;
			authorization_endpoint: string;
			token_endpoint: string;
			registration_endpoint?: string;
		};
		expect(body.issuer).toBe(OAUTH_ISSUER);
		expect(body.authorization_endpoint).toContain("/oauth2/authorize");
		expect(body.token_endpoint).toContain("/oauth2/token");
		expect(body.registration_endpoint).toContain("/oauth2/register");
	});

	it("GET /api/auth/jwks publishes the ES256 public key", async () => {
		// Minting a token first makes sure the keypair exists in D1.
		const identity = await makeIdentity("member");
		await mintToken(identity);
		const res = await selfFetch("/api/auth/jwks");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			keys: Array<{ kty: string; alg?: string; crv?: string }>;
		};
		expect(body.keys.length).toBeGreaterThanOrEqual(1);
		expect(body.keys[0].kty).toBe("EC");
		expect(body.keys[0].alg).toBe("ES256");
		expect(body.keys[0].crv).toBe("P-256");
	});
});

describe("step-05 sign-up hook", () => {
	it("signing up creates a personal company with the user as admin", async () => {
		const email = `hook-${crypto.randomUUID()}@example.test`;
		const res = await selfFetch("/api/auth/sign-up/email", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email,
				password: "TestPass123!",
				name: "Hook User",
			}),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { user?: { id: string; name: string } };
		const userId = body.user?.id;
		expect(userId).toBeTruthy();

		const db = drizzle(env.AUTH_DB);
		const orgs = await db
			.select()
			.from(organization)
			.where(eq(organization.slug, `personal-${userId!.slice(0, 12)}`));
		expect(orgs).toHaveLength(1);
		expect(orgs[0].name).toBe("Hook User's Company");
		const memberships = await db
			.select()
			.from(member)
			.where(eq(member.userId, userId!));
		expect(memberships).toHaveLength(1);
		expect(memberships[0].role).toBe("admin");
		expect(memberships[0].organizationId).toBe(orgs[0].id);
	});
});

describe("step-05 sign-in pages", () => {
	it("GET /login serves the sign-in page", async () => {
		const res = await selfFetch("/login");
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toContain("text/html");
		expect(await res.text()).toContain("Sign in");
	});

	it("GET /select-organization serves the company picker", async () => {
		const res = await selfFetch("/select-organization");
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("Choose a company");
	});

	it("GET /consent without a signed query is a 400", async () => {
		const res = await selfFetch("/consent");
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("Invalid sign-in request");
	});
});

describe("step-05 CIMD fetcher", () => {
	function stubFetch(status: number, body: string | null = "{}"): void {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(body, { status })),
		);
	}

	it("refuses redirects 301, 302, 303, 307 and 308", async () => {
		for (const status of [301, 302, 303, 307, 308]) {
			stubFetch(status);
			await expect(
				fetchClientMetadataResource("https://client.example/metadata.json"),
			).rejects.toThrow(`Refusing redirect (${status})`);
		}
	});

	it("lets 304 Not Modified through", async () => {
		// 304 is a null-body status: the stub must carry no body at all,
		// or the Response constructor itself throws.
		stubFetch(304, null);
		const res = await fetchClientMetadataResource(
			"https://client.example/metadata.json",
		);
		expect(res.status).toBe(304);
	});

	it("lets a 200 response through", async () => {
		stubFetch(200, JSON.stringify({ client_id: "https://client.example" }));
		const res = await fetchClientMetadataResource(
			"https://client.example/metadata.json",
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ client_id: "https://client.example" });
	});

	it("refuses non-HTTPS URLs", async () => {
		stubFetch(200);
		await expect(
			fetchClientMetadataResource("http://client.example/metadata.json"),
		).rejects.toThrow("only https: is allowed");
	});
});

describe("step-05 black-box over live /mcp", () => {
	it("invalid JSON is a JSON-RPC parse error", async () => {
		const { identity } = await (async () => {
			const made = await makeIdentity("member");
			return { identity: made };
		})();
		const token = await mintToken(identity);
		const res = await mcpRequest(token, "this is not json");
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: { code: number } };
		expect(body.error.code).toBe(-32700);
	});

	it("an unknown tool is a JSON-RPC method error, not a crash", async () => {
		// Through the SDK client, which sets the 2026-07-28 envelope and
		// headers (MCP-Protocol-Version, Mcp-Method) itself. A raw fetch
		// would have to reproduce all of them by hand; the parse-error
		// test above already covers the raw path.
		const { client } = await connectAs("member");
		clients.push(client);
		await expect(
			client.callTool({ name: "no_such_tool", arguments: {} }),
		).rejects.toThrow(/no_such_tool/i);
	});

	it("an unknown prompt is an error", async () => {
		const { client } = await connectAs("member");
		clients.push(client);
		await expect(
			client.getPrompt({ name: "no_such_prompt" }),
		).rejects.toThrow();
	});

	it("an unknown resource is an error", async () => {
		const { client } = await connectAs("member");
		clients.push(client);
		await expect(
			client.readResource({ uri: "sales://does-not-exist" }),
		).rejects.toThrow();
	});
});
