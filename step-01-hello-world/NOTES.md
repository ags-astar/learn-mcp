Live /mcp URL: https://learn-mcp-step-01.ghalib-s-ali.workers.dev/mcp

# Step 01: Hello World — notes

A minimal remote MCP server on Cloudflare Workers, speaking Streamable HTTP
at `/mcp`. Two tools, no auth yet: `greet` (required `name`) and `get_time`
(optional IANA `timezone`, defaults to UTC). Built for Stockroom as proof a
client can reach our server from Claude and ChatGPT.

## Files

- `src/index.ts` — the server. A factory builds a fresh `McpServer` on every
  request and registers the two tools; the handler (`createMcpHandler` from
  `agents/mcp/server`, MCP SDK v2 `@modelcontextprotocol/server`) is created
  once at module level and holds no request data.
- `wrangler.jsonc` — Worker name `learn-mcp-step-01`, entry `src/index.ts`,
  `compatibility_date` 2026-12-03, no `nodejs_compat` flag.
- `package.json` / `tsconfig.json` — TypeScript 7, type-check only (`noEmit`),
  `moduleResolution` "bundler", `isolatedModules`, types
  `./worker-configuration.d.ts` and `node`.
- `test/stateless.test.ts` — Vitest + `@cloudflare/vitest-plugin`, including
  the 20-concurrent-calls statelessness test.
- `vitest.config.ts` — wires the Cloudflare Vitest plugin to `wrangler.jsonc`.

## Run

```bash
cd step-01-hello-world
npm install
npm run dev          # local server at http://localhost:8787, MCP at /mcp
```

## Test

```bash
npm run typecheck    # wrangler types && tsc
npm test             # vitest run: 6 tests
```

The tests drive the real server over HTTP with the MCP client library
(`@modelcontextprotocol/client` + `StreamableHTTPClientTransport`) through
the Worker's own `fetch`, so they exercise the same path a client uses.

One testing quirk worth knowing: in-isolate dispatch does not add a `Host`
header, and the SDK v2 handler rejects requests without one (DNS rebinding
protection). The test works around it by setting `host: localhost` on the
Request it sends. Real HTTP clients always send `Host` on the wire, so this
only matters inside tests.

## Inspect with the MCP Inspector

With the local server running (`npm run dev`):

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --method tools/list
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --method tools/call --tool-name greet --tool-arg name=Ali
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --method tools/call --tool-name get_time
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --method tools/call --tool-name get_time --tool-arg timezone=Asia/Karachi
```

## Deploy

```bash
npx wrangler login   # once, with your Cloudflare account
npm run deploy       # prints https://learn-mcp-step-01.<account>.workers.dev
```

The live `/mcp` URL is that address plus `/mcp`. Add it once as a custom
connector in Claude (Customize → Connectors) and as a custom MCP server in
ChatGPT, then ask the model to greet someone to see it call `greet`.

## Why a fresh server per request

`createMcpHandler` calls the factory on every request, so each request gets
its own `McpServer`. If the server were created once at module level, any
state on it (auth context, an in-flight elicitation round, a subscription, a
counter) would be shared across requests: one request's data could leak into
another's response, and concurrent requests could race on the same object.
The 20-concurrent test in `test/stateless.test.ts` guards this — each of the
20 responses must contain only its own name. Anything that must last between
calls belongs in a store (KV, D1, Neon, Durable Object), never in memory.

## Reflection

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
