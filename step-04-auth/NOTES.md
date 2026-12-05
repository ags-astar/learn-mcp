Live /mcp URL: https://learn-mcp-step-04.ghalib-s-ali.workers.dev/mcp

> **Deploy status (2026-12-04): DEPLOYED AND VERIFIED LIVE.**
> Worker `learn-mcp-step-04` is live at the URL above (deployed
> 2026-12-04 ~11:57 PKT, startup 104 ms, no startup error). Unauthenticated
> POST /mcp returns 401 with the RFC 9728 `WWW-Authenticate` challenge
> pointing at `/.well-known/oauth-protected-resource/mcp`; the discovery
> document answers with the authorization server
> `https://learn-mcp-step-04.ghalib-s-ali.workers.dev/api/auth`; a bad
> bearer token returns 401. `BETTER_AUTH_SECRET` is set on the live
> Worker. D1 database `learn-mcp-step-04-auth`
> (`0dba9ef2-4438-49ca-9526-bb1156aa4f6f`) holds all 15 auth tables.
> **Deploy route (not plain wrangler):** the API token still has no D1
> permission (D1 list returns 401 code 10000), so the database and the
> migrations went through the Cloudflare OAuth connection instead, and
> the Worker itself is built by `scripts/build.mjs` — plain wrangler
> bundling produces a Worker that fails at startup with "ZodLazy is not
> a constructor" (see "Hard-won findings"). Deploy with
> `npm run build` then
> `deploy-worker.py --script learn-mcp-step-04 --bundle dist/index.js --compat-date 2026-12-04 --kv NOTES:43ef2ac669c844e98e6f55d508d17929 --d1 AUTH_DB:0dba9ef2-4438-49ca-9526-bb1156aa4f6f`.
> Steps 01–03 are unaffected (verified live, see "Regression" below).
>
> **Fix (2026-12-05, tagged `step-04-done-v2`):** real OAuth access
> tokens carried no `reference_id` claim, so `/mcp` answered 403 to
> every real Claude/ChatGPT sign-in — the original live checks only
> proved the 401 paths, never an authenticated call. The same defect
> was proven live and fixed in Step 05 (4 Dec). Fix: a
> `customAccessTokenClaims` hook on `mcp()` in `src/auth.ts` stamps
> `reference_id` from the company the user picked. Redeployed
> (deployment `7c492032774f45cd89d3829a134ccfc1`) and verified with a
> full live OAuth flow: the token carries `reference_id`, and
> `tools/list`, `create_note` and `list_notes` all return data.
> Tests 54/54 pass.

# Step 04: Authorization with Better Auth and D1 — notes

The step 03 notes server, now behind sign-in. Every request to `/mcp`
needs a valid OAuth access token, every note belongs to one user in one
company, and only a company's admins can list its members. The four notes
tools, the `note://{id}` resource and the `summarize_notes` prompt all
still work — scoped to the signed-in user. Auth data (users, sessions,
companies, memberships, OAuth clients, the JWT signing keys) lives in
Cloudflare D1 (database `learn-mcp-step-04-auth`, bound as `AUTH_DB`);
notes still live in Workers KV (new namespace `learn-mcp-step-04-notes`,
id `43ef2ac669c844e98e6f55d508d17929`, bound as `NOTES`).

## What changed from step 03

- **Better Auth is the auth server** (`src/auth.ts`): email+password
  sign-in, the `organization()` plugin for companies and roles, the
  `jwt()` plugin for ES256 access tokens, `mcp()` from `@better-auth/mcp`
  as the OAuth 2.1 authorization server, and `cimd()` from
  `@better-auth/cimd` for Client ID Metadata Documents. D1 is the store,
  via the drizzle adapter with the generated schema (`src/auth-schema.ts`,
  15 tables, `migrations/0000_messy_krista_starr.sql`).
- **`/mcp` is protected** (`src/index.ts`): `requireMcpAuth` verifies the
  bearer token and rejects a missing one with a JSON-RPC 401 plus the RFC
  9728 `WWW-Authenticate` header pointing at the protected-resource
  metadata. The verified token's `sub` (user), `reference_id` (the
  company picked when connecting) and a role looked up in the `member`
  table on every request are passed into the tool handlers as
  `RequestAuth`. No tool, resource or prompt ever takes a company or user
  ID as input.
- **Notes are per-user**: every KV key is
  `org:<orgId>:user:<userId>:note:<noteId>`, and `list_notes` /
  `resources/list` list only that prefix. A user cannot read, list or
  delete another user's note — not even a colleague in the same company —
  and a failed read reveals nothing about the note (same "No note with
  id" as a missing one).
- **New admin-only tool** `list_company_members`: lists the company's
  members with their roles. A member calling it gets a clear 403-style
  tool error ("Forbidden: ... needs the admin role"), not a scope
  challenge — there is nothing they can grant to fix it.
- **Sign-in pages** (`src/pages.ts`): `/login` (sign in / create an
  account), `/select-organization` (pick the company this connection is
  for), `/consent` (approve the client). They use the Better Auth client
  from esm.sh, pinned to the same versions the Worker uses. The consent
  page is rendered server-side only after the signed OAuth query is
  verified, so the client name shown is the one Better Auth signed.
- **A personal company on first sign-in** (`src/personal-org.ts`): the
  `databaseHooks.user.create.after` hook creates "<name>'s Company" with
  the user as admin (slug `personal-<first 12 of the user id>`). If it
  fails, sign-up still succeeds — the user can create a company from the
  picker page instead.
- **Discovery**: `/.well-known/oauth-protected-resource` (and the RFC
  9728 form `/.well-known/oauth-protected-resource/mcp`),
  `/api/auth/.well-known/oauth-authorization-server`,
  `/api/auth/.well-known/openid-configuration`, `/api/auth/jwks`.
- The MCP handler is created with `legacy: "reject"` — only the
  2026-07-28 protocol, no 2025-era fallback. The SDK v2.4.0 test client
  defaults to the 2025 handshake, so the tests pin it (see "Hard-won
  findings").

## Better Auth config, option by option

In `src/auth.ts`, `createAuth(env)` builds one instance per request
(Better Auth keeps no per-request state in the instance; users, sessions,
clients and keys all live in D1, so a fresh instance per request is safe
and keeps the Worker stateless).

- `baseURL` — the live Worker URL
  (`https://learn-mcp-step-04.ghalib-s-ali.workers.dev`), overridable with
  `BETTER_AUTH_URL` in `.dev.vars` for local development only. It is the
  OAuth issuer's base: the published issuer is this URL **plus the base
  path** (see "The issuer is baseURL + /api/auth" below), so it must be
  the public URL clients see, never localhost.
- `secret` — `env.BETTER_AUTH_SECRET`. Signs sessions and the OAuth
  queries. Set via the Cloudflare API on the live Worker, never in git.
  (`.dev.vars` holds a local-only random value for tests; see
  "Secrets".)
- `database: drizzleAdapter(db, { provider: "sqlite", schema: authSchema })`
  — D1 through drizzle. **The `schema` argument is required**: without it
  the adapter validates against an empty schema and reports every table
  missing even when the tables exist in D1. `authSchema` is the generated
  `src/auth-schema.ts` (the relations it also exports are skipped — only
  Drizzle tables count).
- `disabledPaths: ["/token"]` — the jwt plugin's `/token` route and its
  set-auth-jwt header are off. Both hand out browser session JWTs signed
  with the same key as the OAuth access tokens, and a resource server
  that checks only issuer and audience could accept one as an access
  token.
- `emailAndPassword: { enabled: true }` — sign-in with email and
  password, so a user can create an account on `/login`. No email
  verification: this Worker sends no mail, and the account is created by
  the person signing in.
- `organization()` — companies (tenants) and roles. Every user belongs
  to a company with a role (`admin`, `member`, `owner`); the first
  sign-in creates a personal company (see above).
- `jwt({ disableSettingJwtHeader: true, jwks: { keyPairConfig: { alg: "ES256" } } })`
  — signs the OAuth access tokens (and ID tokens). ES256, so the public
  key in the JWKS endpoint is safe to publish; the keypair is generated
  once and stored in D1 by the plugin, so it is stable across Worker
  copies and restarts. `disableSettingJwtHeader` stops the plugin
  putting a session JWT in an auth header the browser would then send
  everywhere.
- `mcp({ loginPage: "/login", consentPage: "/consent", resource: MCP_RESOURCE, postLogin: {...}, allowDynamicClientRegistration: true, allowUnauthenticatedClientRegistration: true, clientRegistrationDefaultApplicationType: "infer" })`
  — the OAuth 2.1 authorization server. `mcp()` **is** the OAuth
  provider: never add `oauthProvider()` as well. `resource` is the
  protected resource the tokens are bound to (RFC 8707): the `/mcp` URL
  itself. `postLogin.page: "/select-organization"` sends the user to
  pick a company after sign-in and before consent; `shouldRedirect`
  skips the picker when the session already has an active company that
  is theirs (and, on a fresh authorization with several companies, asks
  which one this connection is for); `consentReferenceId` records the
  active company as the token's `reference_id` claim. Dynamic Client
  Registration stays only as the fallback the 2026-07-28 spec still
  allows (see "How clients register" below).
- `cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" })`
  — Client ID Metadata Documents, the spec's preferred registration.
  The fetcher is our own Workers implementation (see "Security review").

## How clients register: CIMD first, DCR as fallback

- **Claude (claude.ai and Claude Desktop) and ChatGPT use CIMD.** Their
  client ID is a URL to their own metadata document (a Client ID Metadata
  Document), which this server fetches and validates — no pre-registration,
  no client secret. That is what the 2026-07-28 spec prefers, and what
  the `cimd()` plugin handles.
- **Dynamic Client Registration is only the fallback.** An older client
  that only speaks DCR can still register at
  `/api/auth/oauth2/register` (`allowDynamicClientRegistration: true`,
  `allowUnauthenticatedClientRegistration: true` because MCP clients are
  public clients with no pre-shared secret; registered clients get only
  the default scopes). Nothing in this step needs DCR, and Claude and
  ChatGPT never use it here.

## Security review

- **Token validation.** `requireMcpAuth` verifies the bearer token
  against the auth server's own JWKS (read in-process from D1, no HTTP
  fetch to the server's own `/jwks`): signature with the ES256 public
  key, `iss` equal to the OAuth issuer, `aud` equal to the `/mcp`
  resource, expiry, and the required `azp` claim. A missing token gets a
  JSON-RPC 401 with the RFC 9728 challenge; a bad signature, wrong
  audience, expired token or missing `azp` all get 401; a token with no
  company, or for a company the user is not a member of, gets a JSON-RPC
  403 before any tool runs. Tests cover every one of these cases.
- **The issuer is baseURL + /api/auth.** The OAuth issuer is
  `https://learn-mcp-step-04.ghalib-s-ali.workers.dev/api/auth` — the
  base URL with the `/api/auth` base path — and real access tokens carry
  exactly that `iss` (see `OAUTH_ISSUER` in `src/auth.ts`). The jwt
  plugin's own default `iss` is the bare origin (without `/api/auth`),
  which the verifier does **not** accept. Any token minted by hand (for
  example in tests) must set `iss` to the full issuer.
- **Identity comes from the token, never from tool input.** `sub` is the
  user, `reference_id` is the company, and the role is re-read from the
  `member` table on every request — removing or demoting a member takes
  effect on the next call. No tool, resource or prompt accepts a company
  or user ID as an argument.
- **Tenant isolation.** KV keys start with `org:<orgId>:user:<userId>:`,
  list operations use that prefix only, and a read of another user's
  note returns the same "not found" as a missing one (no existence leak).
  The test suite proves isolation: one user cannot read, list or delete
  another user's note, including a colleague in the same company; a
  member cannot call `list_company_members`; an admin can. A cross-tenant
  leak would fail this step outright.
- **Redirect URIs.** The authorization server only redirects to URIs the
  client registered (CIMD document or DCR registration). The consent page
  shows the redirect host from the **signed** query, and the signed query
  is verified server-side before the page renders — a changed or expired
  query gets a 400. The client name shown is what the client calls
  itself; it is not a verification.
- **Secrets.** `BETTER_AUTH_SECRET` is set via the Cloudflare API
  (`PUT /accounts/{id}/workers/scripts/{script}/secrets`) and never
  appears in git, logs or the bundle (the built bundle contains the env
  var name, not a value). Local development uses `.dev.vars` (gitignored;
  a random test-only value) with `.dev.vars.example` committed as the
  placeholder template. The JWT signing keypair is generated once and
  stored in D1; the private key never leaves the database.
- **CORS.** This Worker sets no CORS headers of its own: the MCP
  endpoint is called by Claude and ChatGPT server-side (their MCP
  connectors), not by browser JavaScript, so there is nothing to allow.
  The sign-in pages are same-origin HTML served by the Worker itself.
  The SDK v2 handler keeps its DNS-rebinding protection (requests without
  a `Host` header are rejected).
- **CIMD fetcher** (`src/cimd-fetch.ts`). The plugin needs a transport
  that fetches a client's metadata document. Ours is a Workers
  implementation with two enforced rules and one honest limit:
  - HTTPS only — any other scheme is refused.
  - Redirects **301, 302, 303, 307 and 308 are refused** (the fetch is
    never followed to another URL, so a metadata document cannot be
    swapped for one hosted elsewhere). **304 Not Modified is let
    through**: the plugin revalidates a cached document with
    `If-None-Match`, and a 304 means the cached document is still good.
    Every other status passes through untouched; the plugin decides what
    it means. There is a unit test for each redirect status, for 304,
    for a 200, and for a non-HTTPS URL.
  - Limit: the plugin's contract also asks the transport to resolve the
    hostname exactly once, reject special-use addresses and pin the
    approved address. A Worker has no raw DNS or socket API, so
    resolve-once and pinning **cannot** be implemented here: the
    platform's fetch does TLS validation against the hostname, and the
    plugin validates the document itself. That is the honest limit of
    the Workers runtime.
- **No SSO yet.** The optional SSO prompt (step 9 in the step README) is
  not done — noted as a possible later addition. Sign-in is email and
  password only.

## Checklist: connect and sign in

The deploy is live — the steps below are ready to run.

**claude.ai**
1. Open claude.ai → Settings → Connectors → Add custom connector.
2. Server URL: `https://learn-mcp-step-04.ghalib-s-ali.workers.dev/mcp`.
3. Claude starts OAuth: sign in (or create an account) on `/login`.
4. Pick the company on `/select-organization` — this is the company the
   connection will use.
5. Approve on `/consent`. Claude returns to the chat; the connector shows
   as connected.
6. Ask Claude to list your notes, then create one and ask for it back —
   it should only ever see your notes.

**Claude Desktop**
1. Settings → Connectors (or the MCP settings) → Add custom connector,
   same URL as above.
2. Same sign-in → company → consent flow in the browser window that
   opens.
3. Restart Claude Desktop if the connector does not appear, then check
   the tools list shows `list_notes`, `get_note`, `create_note`,
   `delete_note`, `list_company_members`.

**ChatGPT**
1. Settings → Apps / Connectors (ChatGPT Plugins, developer mode) → Add
   a custom MCP server, same URL.
2. ChatGPT starts OAuth: same sign-in → company → consent flow.
3. In a chat, check the server is listed, then ask for a notes summary
   (`summarize_notes` is offered as a prompt where the client shows
   prompts).

**If sign-in fails:** check the URL is exactly the live one above; the
consent page shows which client is asking and where it will send you
back — if either looks wrong, deny and start over. A "not a member"
error means the account is not in the company the connection was made
for; ask a company admin to add you, then connect again.

## Hard-won findings (for the next step)

- **The OAuth issuer includes `/api/auth`.** `ctx.context.baseURL` is
  the configured base URL **with the base path appended**, so the issuer
  is `.../api/auth` and the authorization-server metadata publishes it.
  The jwt plugin's default `iss` is the bare origin — a token minted
  with the default is rejected as "invalid access token" even though the
  signature, audience and expiry are all right. Test tokens must set
  `iss` explicitly (`OAUTH_ISSUER`).
- **Pass the schema to the drizzle adapter.** `drizzleAdapter(db,
  { provider: "sqlite" })` without `schema` makes Better Auth report
  every table missing at first use, even with the tables in D1 — the
  check introspects the schema object, not the live database.
- **The SDK v2.4.0 test client defaults to the 2025 handshake.**
  Its `LATEST_PROTOCOL_VERSION` is `2025-11-25`, and the server
  (`legacy: "reject"`) only accepts `2026-07-28`. Tests pin the client
  with `versionNegotiation: { mode: { pin: "2026-07-28" } }` in
  `test/helpers.ts`. Raw requests need the same treatment: the
  `MCP-Protocol-Version` header, the `Mcp-Method` (and `Mcp-Name` for
  tools/call) headers, and the `_meta` envelope naming the version.
- **The local D1 emulation's `exec()` fails on multi-line SQL**
  ("incomplete input" — it reads only the first line). The test harness
  applies the migration with `prepare(statement).run()` instead, one
  statement at a time.
- **The MCP handler is built per request, not at module level.**
  `createMcpHandler`'s factory receives only the MCP request context —
  not the Worker `env` — so the handler (which closes over `env.NOTES`
  and `env.AUTH_DB`) is created inside `fetch()`. That is the step 03
  pattern, kept here.
- **The protected-resource metadata URL carries the resource path.**
  For a resource at `/mcp` it is
  `/.well-known/oauth-protected-resource/mcp`, not
  `/mcp/.well-known/oauth-protected-resource` (which 404s).
- **D1 went through the OAuth connection, not the API token.** The
  deploy API token has no D1 permission (D1 list returns 401 code
  10000), so the database was created and the migration applied through
  the Cloudflare OAuth connection (`/opt/hatch/bin/cloudflare
  execute`), which is authenticated as ghalib.s.ali@gmail.com and CAN
  reach D1. Two API facts: the D1 REST API has **no /batch endpoint**
  (POST .../batch returns 404 "Route not found") — apply a migration
  one statement per POST to .../query; and a shell-quoting slip in a
  `sqlite_master` query produced a bogus "no such column: able" error,
  so build D1 request JSON with code (json.dumps), never by hand in a
  shell string. If the token later gains D1:Edit, `d1.py` works again
  for D1 — but its `exec` path still assumes /batch, so fix that first.
- **ZodLazy is not a constructor: the custom build (scripts/build.mjs).**
  A plain wrangler bundle of this step fails Cloudflare's upload
  validation (error 10021): `@modelcontextprotocol/server` calls
  `z.lazy()` at module top level, but esbuild wraps zod in lazy `__esm`
  initializers, so `ZodLazy` is still unassigned when that call runs.
  The trigger is better-auth 1.7.29's dynamic `import()` calls — the
  memory adapter (`adapter-base.mjs`), the generic kysely adapter
  (`adapter-kysely.mjs`) and the oauth-provider's
  `resource-challenge -> authorize` import — which pull zod's module
  graph into lazy initialization. It is NOT a duplicate zod copy
  (single deduped 4.6.7; a 4.5.4 downgrade changes nothing) and NOT a
  CJS/ESM mix. The fix, in `scripts/build.mjs` (esbuild JS API):
  stub the two unreachable adapters (this Worker always passes a
  drizzleAdapter function as `database`, so neither branch can run;
  the stubs throw loudly if ever called) and rewrite the
  resource-challenge dynamic import to a static import (its
  `private_key_jwt` path must keep working, and does — the two modules
  form an ordinary static cycle). `wrangler.jsonc` points `main` at
  `dist/index.js` with `build.command` running this script, so
  `wrangler deploy`, `wrangler dev` and the tests all use it; `npm run
  build` runs it directly. **Carry this forward:** step 05 copies
  step 04, so it must copy `scripts/` too, or its build breaks the
  same way. Verify any future build with `node -e
  "import('./dist/index.js')"` — it must print no ZodLazy error — before
  deploying.
- **KV `list()` lags writes ~1–2 min** (eventual consistency, carried
  over from step 03); direct reads are immediate. The `notifications/
  resources/list_changed` announcement reaches only the client whose
  request changed the notes (per-handler bus; real broadcast needs
  Durable Objects, step 11) — see step 03 NOTES.md.

## QCR (2026-12-04)

- **Unit** — 54/54 Vitest tests pass in the Workers runtime
  (`test/notes.test.ts`, `test/resources-prompts.test.ts`,
  `test/auth.test.ts`): tools (5), resources, prompt, auth helpers,
  schema validation, CIMD fetcher cases. Typecheck clean
  (`wrangler types && tsc`).
- **Integration** — in-isolate (SELF.fetch): 401 path with discovery
  info, discovery endpoints, per-user scoping with two users, member vs
  admin, sign-up hook creates the personal company. **Live integration
  (2026-12-04 ~11:57 PKT):** unauthenticated POST /mcp returns 401
  with the RFC 9728 challenge and JSON-RPC "missing authorization
  header"; `/.well-known/oauth-protected-resource/mcp` answers with the
  authorization server; a bad bearer token returns 401. Full OAuth
  sign-in from Claude/ChatGPT cannot be done from this VM — see
  "Checklist" below.
- **Stress** — 20 concurrent creates under one user, each only its own
  note; 20 concurrent resource reads of the same note; all pass.
- **Black-box** — bad method (GET /mcp → 401), invalid JSON-RPC
  (parse error -32700), unknown tool / prompt / resource, missing note,
  missing/invalid/expired/wrong-audience/no-azp token — all return clean
  errors, no crash. Live black-box (2026-12-04): GET is not probed live
  (the 401 path is covered by the POST check above); the rest were
  verified in-isolate.
- **Regression (live, 2026-12-04)** — step-01 `greet(Ali)` still
  answers "Hello, Ali!"; step-02 `tools/list` still shows 4 tools;
  step-03 `resources/templates/list` still shows `note://{id}`.
  Steps 01–03 undisturbed.

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next, on my own:
