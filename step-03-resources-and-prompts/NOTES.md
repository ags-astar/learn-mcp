Live /mcp URL: https://learn-mcp-step-03.ghalib-s-ali.workers.dev/mcp

# Step 03: Resources and Prompts — notes

The step 02 notes server, now also listing each note as a resource
(`note://{id}`) and offering one prompt, `summarize_notes` (optionally for
a tag). The four notes tools stay, so the same data is reachable all three
ways. Notes live in Workers KV (namespace `learn-mcp-step-03-notes`, bound
as `NOTES`).

## What changed from step 02

- Every note is published as a resource via a `note://{id}` resource
  template. `resources/list` is built from the template's `list` callback
  (one entry per note); `resources/read` returns the note's text.
- One prompt, `summarize_notes`, with an optional `tag` argument. Its
  messages tell the model to use `list_notes`/`get_note` and the `note://`
  resources.
- `create_note` and `delete_note` send a `notifications/resources/
  list_changed` notification (see "Notifications" below).
- `get_note` now returns the same text as the resource (`noteText`), so a
  note reads the same whichever way it is reached.
- The deliberately bad `do_stuff` tool (`src/bad-design.ts`) and
  `DESIGN_COMPARISON.md` are carried over unchanged from step 02, still
  never registered.

## The three MCP primitives, and who controls each

- **Tools** — the **model** chooses them. The model reads a tool's name,
  description and schema and decides when to call it. Use a tool when the
  work has side effects, needs parameters the model chooses, or should
  happen on the model's initiative (`list_notes`, `get_note`,
  `create_note`, `delete_note`).
- **Resources** — the **host app or the user** chooses them. A resource is
  read-only data at a URI; the host browses what is available and attaches
  what it wants to the conversation. The model never picks a resource. Use
  one for reference data the user wants to add on purpose (`note://{id}`).
- **Prompts** — the **user** chooses them, usually from a slash menu. A
  prompt is a named message template with arguments; picking it drops its
  messages into the conversation. The prompt itself does nothing — it is a
  starting point (`summarize_notes`).

## Why MCP prompts are rarely used today, and what step 10 does instead

Prompts are still in the spec and not deprecated, but few servers use
them. Three reasons: a prompt is only a starting message — it cannot carry
procedures, checks, or knowledge the model can consult mid-task; it loads
only when the user remembers to pick it, so it never helps unprompted; and
client support is uneven (some clients hide prompts, or show them only in
a menu the user never opens).

A skill served over MCP (step 10) differs on all three points. **Who
picks it:** the model, not the user — the server advertises the skill and
the model loads it when the task needs it. **When it loads:** at the
moment the work calls for it, mid-conversation, not only when the user
starts something. **Why it works better across clients:** a skill is a
`skill://` resource the model reads with `resources/read`, so it travels
with the server to any client that can read resources — no slash menu, no
per-client prompt UI. Prompts stay useful for one thing: a canned opening
a person deliberately picks ("summarize my notes"). Anything that is a
procedure belongs in a skill.

## Notifications: who actually hears the list-changed ping

When a note is created or deleted, the tool sends
`notifications/resources/list_changed` with the request context's notify
(`ctx.mcpReq.notify(...)`), which ties the notification to the request
being handled. Two things I found while building this, both verified
against the SDK source and on the wire:

1. The bare `server.sendResourceListChanged()` never reaches the wire
   here. It sends with no related request id, and the per-request
   transport silently drops a notification that is not tied to the
   in-flight request id. The request context's `notify` is the call that
   associates the notification with the current request — that is the
   "handler's notify controls" for this architecture.
2. The notification reaches **the client whose request changed the
   notes**, on that request's own response stream (proven: the create
   response carries the notification event just before the result). It
   does **not** reach a separate `subscriptions/listen` stream. Each
   request gets a fresh handler with its own event bus (the handler is
   built inside `fetch`, closing over that request's `env`, because the
   `createMcpHandler` factory receives no `env`), and the Agents SDK
   wrapper deliberately does not expose a shared `bus` option — passing
   one throws. A listen stream subscribes to its own handler's bus, so a
   notification published on another handler's bus never arrives there.

Why that is fine for this step: the notification is only a hint to
re-list, never the data. The notes themselves are always read from KV,
so any client that re-lists gets the truth whether or not it heard the
ping — and the creating client, which is the one that needs to know, does
hear it. A real broadcast to every connected client would need shared
pub/sub across Worker isolates (Durable Objects, step 11); that is
beyond what a notes demo needs.

Two-curl check against `npm run dev` (the README's method — curl A
holds a `subscriptions/listen` stream open, curl B creates a note while
it is open; modern era, so both curls send the `MCP-Protocol-Version:
2026-07-28`, `Mcp-Method`, and `Mcp-Name` headers plus the `_meta`
envelope): the listen stream was acknowledged with
`resourcesListChanged: true`, the create response carried
`notifications/resources/list_changed` before its result, and the listen
stream received **nothing** from the create — exactly the limit above.
Script: `/tmp/step03-two-curl.py` (kept on the VM, not part of the step).

## Tool, resource or prompt? — every feature

| Feature | Primitive | Why |
|---|---|---|
| `list_notes` | Tool | The model decides which notes to look at, with filters it chooses (customer, kind, limit). |
| `get_note` | Tool | The model picks one note by id when it needs the detail. |
| `create_note` | Tool | A side effect (writes KV); only a tool can do that. |
| `delete_note` | Tool | A destructive side effect; a tool, with `destructiveHint`. |
| `note://{id}` | Resource | Read-only data the user attaches on purpose ("attach this note to the chat"). The model never picks it. |
| `summarize_notes` | Prompt | A canned opening the user picks; it does nothing itself, it tells the model to use the tools and resources. |

What should move: nothing. The one candidate is `get_note` — a read-only
fetch could be resource-only, but the model needs a way to read a note it
discovered through `list_notes`, and resources are not model-picked, so
the tool stays. `summarize_notes` will move to a skill in step 10: a
summary procedure is reusable know-how, and a skill loads when the model
needs it instead of waiting for the user to pick it.

## How to use it in the clients

- **claude.ai / Claude Desktop:** add the live `/mcp` URL as a custom
  connector (as for step 01). Notes appear as attachable resources —
  look for the attach/paperclip control and pick a `note://` entry — and
  `summarize_notes` appears in the slash menu. Ask for a summary without
  picking the prompt and the model will use the tools instead.
- **ChatGPT:** add the URL as a custom MCP server (ChatGPT Plugins /
  developer mode). ChatGPT's support for resources and prompts varies by
  version: if a note cannot be attached or the prompt does not appear,
  the tools still work — ask ChatGPT to list the notes and it will call
  `list_notes`. Record what ChatGPT shows in the screenshots.
- **If a client does not show resources or prompts yet:** check with the
  MCP Inspector against the local server (`npm run dev`, then
  `npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp
  --method resources/list` / `prompts/list`). The Inspector renders all
  three primitives; the live `/mcp` URL was verified the same way with
  curl (see Verification).

## Verification

- `npm run typecheck`: clean.
- `npm test`: **21/21 pass** — 11 carried from step 02 (tools, lifecycle,
  errors, filters, 20 concurrent creates) + 10 new: template listed,
  resources/list empty then populated, resources/read returns the note
  text (same text as `get_note`), missing-note read errors,
  resources/list drops a deleted note, 20 concurrent resource reads,
  prompts/list + prompts/get with and without `tag`, and create/delete
  each sending `notifications/resources/list_changed` to the caller.
- Live deploy verified with curl JSON-RPC against
  `https://learn-mcp-step-03.ghalib-s-ali.workers.dev/mcp`: initialize
  (server `learn-mcp-step-03` v0.1.0, all three primitives advertise
  `listChanged`), tools/list (4 tools), resources/list (empty, then the
  created note, then empty again), resources/templates/list
  (`note://{id}`), prompts/list (`summarize_notes`, optional `tag`),
  prompts/get with and without the tag, create → resources/read →
  delete → get-after-delete errors. The live namespace was left empty
  (verification notes deleted).
- MCP Inspector locally against `npm run dev`: tools/list, resources/list
  and prompts/list all render; resources show name, title, URI,
  description and MIME type.
- One live quirk, not a bug: a note created seconds earlier does not
  appear in `resources/list` / `list_notes` at once — Workers KV `list()`
  is eventually consistent (up to about a minute). Direct reads
  (`get_note`, `resources/read`) see the note immediately. Verified live:
  the note appeared in both lists about two minutes after creation.

## Reflection

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
