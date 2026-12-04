Live /mcp URL: https://learn-mcp-step-02.ghalib-s-ali.workers.dev/mcp

# Step 02: Designing Good Tools — notes

Stockroom account notes for sales reps: `list_notes`, `get_note`,
`create_note`, `delete_note`, stored in Workers KV (namespace
`learn-mcp-step-02-notes`, bound as `NOTES`).

## What changed from step 01

- The demo tools (`greet`, `get_time`) are replaced by the notes toolset.
- Storage moved to Workers KV. A note is JSON under the key `note:<uuid>`.
  Memory would fail once the server is online: Cloudflare may run many
  copies of the Worker, and anything kept in one copy's memory can vanish
  between calls — or live on a different copy from the one that answers the
  next request. KV is the shared store every copy reads.
- The MCP handler factory receives no `env` (it gets only the request
  context), so the handler is built inside `fetch`, closing over that
  request's `env`. A new handler — and a new McpServer — is made for every
  request, so nothing is shared between requests and the server stays
  stateless. This is the one deliberate change from step 01's module-level
  handler, and it exists only so the tools can reach the NOTES binding.

## Tool design decisions

- Names use the user's words (`list_notes`, `create_note`) so clients that
  search tools by the request's words surface them; descriptions say when
  to use each tool.
- Schemas are tight: `title` (1–120) and `body` (1–2000) required on
  create; `kind` is an enum (`call`, `meeting`, `follow-up`, `general`);
  `limit` is an int 1–50. Invalid calls fail before any work happens.
- Every tool returns structured content next to a short text summary.
- Annotations: `readOnlyHint` on `list_notes` and `get_note`,
  `destructiveHint` on `delete_note`.
- Errors are recoverable: a missing note returns "No note with id … Call
  list_notes to see the notes that exist", never a thrown opaque failure.
- The deliberately bad version (`do_stuff`: vague name, loose schema, no
  description) lives in `src/bad-design.ts`, never registered; see
  `DESIGN_COMPARISON.md` for why the good version gets called correctly
  more often.

## Verification

- `npm run typecheck`: clean.
- `npm test`: 11/11 pass (tools/list + annotations, empty list, full
  create → get → list → delete lifecycle, missing-note errors, delete of a
  missing note, customer/kind filters + limit, invalid input rejected,
  limit 0 rejected, 20 concurrent creates each returning only its own note).
- Live deploy verified with curl JSON-RPC (see below).

## Reflection

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
