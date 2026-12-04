import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt, organization } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/d1";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { ensurePersonalOrg } from "./personal-org";
import * as authSchema from "./auth-schema";

// ---------------------------------------------------------------------------
// Better Auth instance for step 05.
//
// One instance is built per request (createAuth is called inside fetch).
// Better Auth keeps no per-request state in the instance itself: users,
// sessions, clients, consents and the JWT signing keys all live in D1, so
// a fresh instance per request is safe and keeps the Worker stateless.
//
// Base URL: the live Worker URL. It is the OAuth issuer, so it must be the
// public URL the clients see, never localhost. Override with
// BETTER_AUTH_URL (in .dev.vars) only for local development.
// ---------------------------------------------------------------------------

export const LIVE_BASE_URL = "https://learn-mcp-step-05.ghalib-s-ali.workers.dev";
export const MCP_RESOURCE = `${LIVE_BASE_URL}/mcp`;
// The OAuth issuer: Better Auth mounts the auth server under the /api/auth
// base path, so the issuer is the base URL WITH that path. Access tokens
// carry this iss, the discovery documents publish it, and requireMcpAuth
// expects it. The plain origin (without /api/auth) is what the jwt
// plugin uses as its default iss when signing — which is NOT this value,
// so any token minted by hand must set iss to this explicitly.
export const OAUTH_ISSUER = `${LIVE_BASE_URL}/api/auth`;

export function createAuth(env: Env) {
	const baseURL = env.BETTER_AUTH_URL ?? LIVE_BASE_URL;
	const db = drizzle(env.AUTH_DB);

	// The postLogin callbacks below need the auth instance (to list the
	// user's companies), but they are defined inside the config object
	// before the instance exists. The holder is filled right after
	// construction; the callbacks only run at request time, by when it is
	// set. It is typed by the one API surface the callbacks use, not by
	// the instance type: typing it as the instance type would make
	// createAuth's return type circular (TS7023), because the config
	// object references the holder and the instance type is inferred
	// from the config.
	interface AuthInstanceForPostLogin {
		api: {
			listOrganizations: (args: {
				headers?: Headers;
			}) => Promise<Array<{ id: string }>>;
		};
	}
	let authInstance: AuthInstanceForPostLogin | undefined;

	const auth = betterAuth({
		baseURL,
		secret: env.BETTER_AUTH_SECRET,
		// The schema object is required: the adapter validates the tables
		// Better Auth writes against it at startup (a missing schema
		// reads as every table missing, even when the tables exist in
		// D1), and uses it to map model names to tables. The relations
		// the generated file also exports are skipped by that check —
		// only Drizzle tables count.
		database: drizzleAdapter(db, { provider: "sqlite", schema: authSchema }),
		// The JWT plugin's /token route and its set-auth-jwt header are
		// disabled: both hand out browser session JWTs signed with the same
		// key as the OAuth access tokens, and a resource server that checks
		// only issuer and audience could accept one as an access token.
		disabledPaths: ["/token"],
		// Sign-in with email and password, so a user can create an account
		// and sign in on the /login page. No email verification: this Worker
		// sends no mail, and the account is created by the person signing in.
		emailAndPassword: { enabled: true },
		plugins: [
			// Companies (tenants) and roles. Every user belongs to a company
			// with a role (admin, member, owner); the first sign-in creates
			// a personal company (see databaseHooks below).
			organization(),
			// Signs the OAuth access tokens (and ID tokens). ES256, so the
			// public key in the JWKS endpoint is safe to publish; the
			// keypair is generated once and stored in D1 by the plugin, so
			// it is stable across Worker copies and restarts.
			// disableSettingJwtHeader stops the plugin putting a session JWT
			// in an auth header the browser would then send everywhere.
			jwt({
				disableSettingJwtHeader: true,
				jwks: { keyPairConfig: { alg: "ES256" } },
			}),
			// The OAuth 2.1 authorization server for MCP clients. mcp() IS
			// the OAuth provider: never add oauthProvider() as well.
			// resource is the protected resource the tokens are bound to
			// (RFC 8707): the /mcp URL itself.
			mcp({
				loginPage: "/login",
				consentPage: "/consent",
				resource: MCP_RESOURCE,
				// The access token must carry the company the user picked,
				// as its `reference_id` claim: /mcp reads the company from
				// the verified token and never from a tool argument. The
				// OAuth provider does NOT put it there by itself — the
				// consent stores it and the code carries it, but
				// createJwtAccessToken only stamps the standard claims
				// (sub, aud, azp, scope, sid, ...) plus whatever
				// customAccessTokenClaims returns. Without this hook a
				// real OAuth token has no reference_id and /mcp answers
				// 403 ("No company was chosen...") to every real client,
				// even though the consent and the session both name the
				// company. Found by the live T8 proof (4 Dec 2026): the
				// issued token decoded with no reference_id claim while
				// the consent row and the session both held
				// demo-stockroom. The in-isolate tests never caught it:
				// they mint tokens by hand with reference_id already in
				// the payload. `reference_id` is not a reserved claim, so
				// it survives the provider's stripReservedClaims.
				customAccessTokenClaims: async ({ referenceId }) => ({
					...(referenceId ? { reference_id: referenceId } : {}),
				}),
				// After sign-in and before consent, the user picks which
				// company they are connecting as. Consent is then stored
				// per (user, client, company), and the access token carries
				// that company as its `reference_id` claim.
				postLogin: {
					page: "/select-organization",
					shouldRedirect: async ({ session, headers, isContinuation }) => {
						const orgs = await authInstance!.api.listOrganizations({ headers });
						// No active company, or the active one is not theirs:
						// they must pick one.
						if (!orgs.some((org) => org.id === session.activeOrganizationId)) {
							return true;
						}
						// On a fresh authorization with several companies,
						// ask which one this connection is for.
						return !isContinuation && orgs.length > 1;
					},
					consentReferenceId: ({ session }) =>
						(session.activeOrganizationId as string | undefined) ?? undefined,
				},
				// Dynamic Client Registration stays only as the fallback the
				// 2026-07-28 spec still allows. Claude and ChatGPT use CIMD
				// (see NOTES.md); an older client that only speaks DCR can
				// still register. Unauthenticated registration is on because
				// MCP clients are public clients with no pre-shared secret.
				// Registered clients get only the default scopes.
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				clientRegistrationDefaultApplicationType: "infer",
			}),
			// Client ID Metadata Documents (preferred by the 2026-07-28
			// spec). The fetcher is our own Workers implementation: it
			// refuses redirects and lets 304 (revalidation) through.
			cimd({
				fetchClientMetadataResource,
				metadataProfile: "mcp-2026-07-28",
			}),
		],
		databaseHooks: {
			user: {
				create: {
					// A first sign-in creates a personal company for the
					// user, with the user as its admin. If this fails the
					// sign-up must not fail with it: the user can still sign
					// in, and the /select-organization page offers to create
					// a company then.
					after: async (user) => {
						try {
							await ensurePersonalOrg(db, user);
						} catch (error) {
							console.error("personal company creation failed", error);
						}
					},
				},
			},
		},
	});

	authInstance = auth as unknown as AuthInstanceForPostLogin;
	return auth;
}
