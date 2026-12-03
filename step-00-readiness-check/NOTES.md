# Step 00 plan — readiness check

## Tool versions (checked 2026-12-03, on Muse's VM — Ali asked for the work to be done there)

- Node: v24.22.1
- npm: 10.9.4
- git: 2.43.0
- Wrangler: 4.170.0

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes | Fork created at github.com/ags-astar/learn-mcp; cloned locally. NOTES.md committed, tagged `step-00-done`, pushed. |
| 2. The terminal | Yes | `node`, `npm`, `git`, `npx wrangler` all print versions (Node 24.22.1 meets the 24.22.1+ requirement). `export STOCKROOM_ENV=dev` then `echo $STOCKROOM_ENV` prints `dev` in the same shell; a clean shell prints nothing, because an export lives only in the shell session that set it. |
| 3. Reading TypeScript | Yes | `checkStock({ sku: "A-1", quantity: 2.5 }, url)` returns `{ ok: false, message: "sku and a positive whole quantity are required" }` because the schema requires a whole number (`.int()`), so validation fails before any request is sent. `await` before `fetch` because `fetch` returns a promise and `await` waits for the response. A 404 returns `{ ok: false, message: "Stock service answered 404" }` because `res.ok` is false outside 200–299. |
| 4. HTTP, JSON and APIs | Yes | `curl -i https://api.github.com/repos/panaversity/learn-mcp` returns `HTTP/1.1 200 OK`, `Content-Type: application/json; charset=utf-8`, `"default_branch": "main"`. A repo that doesn't exist gives `404 Not Found`. |
| 5. SQL basics | Yes | Query returns one row: `Karachi Foods | 500`. `WHERE o.total > 100` removes order 12 (total 50) before grouping, so Lahore Traders has no orders left; Karachi Foods' orders 300 + 200 add up to 500. `orders.customer_id` is a foreign key pointing at `customers.id`. |
| 6. Keeping secrets safe | Yes | `.gitignore` lines 11–13 ignore `.dev.vars` and `.dev.vars.*` but not `.dev.vars.example`. A Worker reads `NEON_URL` locally from `.dev.vars` and in production from a secret set with `wrangler secret put NEON_URL`. A pushed real key must be rotated first — deleting the commit isn't enough, because the fork is public and the key may already have been copied. |
| 7. Working with Claude in a Claude project | Not passed here — needs Ali's Claude account | Setting up a Claude project, threads, permissions and the `build-mcp-server` skill needs Claude Desktop / the Claude app on Ali's account, which isn't on this VM. Equivalent safeguards applied on this VM: the agent works in the local clone, never commits or pushes without Ali's word, and Ali reviews every change before it reaches GitHub. |

## Reflection (Ali — in your own words)

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
