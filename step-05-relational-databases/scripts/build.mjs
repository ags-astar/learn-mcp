// Custom build for step-05-relational-databases.
//
// WHY THIS EXISTS (not `wrangler deploy`): better-auth 1.7.29 ships
// dynamic import() calls that make esbuild wrap the whole module graph
// (including zod) in lazy `__esm` initializers. With that layout,
// @modelcontextprotocol/server's top-level `z.lazy()` call runs before
// zod's `ZodLazy` class is initialized, and the Worker fails at startup
// with "ZodLazy is not a constructor" (Cloudflare upload validation
// error 10021). Steps 01-03 do not hit this: their graph has no
// better-auth, so esbuild inlines zod at top level in evaluation order.
//
// The three dynamic imports in our graph, and how this build handles them:
//  1. better-auth adapter-base -> @better-auth/memory-adapter. Only used
//     when NO database adapter is passed. This Worker always passes a
//     drizzleAdapter function as `database`, so the branch never runs.
//     -> stubbed with a module that throws loudly if ever called.
//  2. better-auth adapter-kysely -> ../adapters/kysely-adapter/index.mjs.
//     Only used for direct-database configs (a Kysely instance or a
//     connection string). Same reasoning as (1): never runs here.
//     -> stubbed the same way.
//  3. oauth-provider resource-challenge -> ./authorize-*.mjs (dynamic, for
//     private_key_jwt client assertions). This one MUST keep working: an
//     OAuth client may authenticate with a client assertion. -> the
//     dynamic import is rewritten to a static import, so the two modules
//     form an ordinary static cycle that esbuild orders correctly.
//     Behaviour is preserved; only the loading mechanism changes.
//  4. pg (node-postgres) requires Node builtins (`events`, `util`,
//     `crypto`, `dns`, ...) at the top of its CJS files. With
//     platform "node" esbuild leaves those as `__require("events")`
//     calls in the ESM output, and workerd rejects the bundle at
//     upload validation with "Dynamic require of \"events\" is not
//     supported" (Cloudflare error 10021). -> every static
//     `require('<builtin>')` in any bundled node_modules file is
//     rewritten to a static `import * as ... from "node:<builtin>"`
//     (see the nodeBuiltins plugin). The rewritten files keep their
//     `module.exports`, which esbuild still wraps in `__commonJS`,
//     so behaviour is preserved; only the loading mechanism changes.
//     The rewrite is scoped to node_modules (our own src/ is ESM
//     and already imports builtins statically). Lazy requires that
//     never run in Workers (`net`/`tls` in pg's Node stream path —
//     pg picks its CloudflareSocket path here — `fs` for SSL cert
//     files, `pgpass`) are rewritten too; importing `node:net` /
//     `node:fs` at module top level is harmless in workerd (no
//     socket is opened, no file is read by the import itself).
//     The one `require('pg-native')` is lazy (only on `pg.native`
//     access, which this Worker never does) and is left alone: it
//     is a package, not a builtin.
//
// Usage: `npm run build` (or `node scripts/build.mjs`) from this folder.
// Output: dist/index.js (gitignored). Deploy with the deploy helper,
// e.g. deploy-worker.py --script learn-mcp-step-05 --bundle dist/index.js ...
// Do NOT `wrangler deploy` this step without this build: plain wrangler
// bundling reproduces the ZodLazy failure. (wrangler.jsonc points `main`
// at dist/index.js and `build.command` at this script, so `wrangler deploy`
// also goes through it.)
import * as esbuild from "esbuild";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const stepDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const stubDir = path.join(stepDir, "scripts", "stubs");

const plugin = {
  name: "step-05-better-auth-dynamic-imports",
  setup(build) {
    // (1) Memory adapter: unreachable in this Worker (see header).
    build.onResolve({ filter: /^@better-auth\/memory-adapter$/ }, () => ({
      path: path.join(stubDir, "memory-adapter.mjs"),
    }));
    // (2) Generic kysely adapter: unreachable in this Worker (see header).
    build.onResolve(
      { filter: /\/adapters\/kysely-adapter\/index\.mjs$/ },
      () => ({ path: path.join(stubDir, "kysely-adapter.mjs") }),
    );
    // (3) resource-challenge -> authorize: dynamic import becomes static.
    build.onLoad({ filter: /resource-challenge-[^/]*\.mjs$/ }, async (args) => {
      let contents = await readFile(args.path, "utf8");
      const re =
        /await import\("(\.\/authorize-[^"]+\.mjs)"\)\.then\(\(n\) => n\.o\)/;
      const m = contents.match(re);
      if (!m) return undefined;
      const specifier = m[1];
      contents = contents.replace(re, "__clientAssertionExports");
      contents =
        `import { o as __clientAssertionExports } from "${specifier}";\n` +
        contents;
      return { contents, loader: "js" };
    });
    // (4) node_modules: Node builtin requires become static node: imports.
    // esbuild leaves require('events') etc. as __require("events") calls
    // in ESM output, which workerd rejects at upload validation.
    // Rewriting to `import * as __pgNode_x from "node:x"` keeps the
    // module namespace identical (require('events') === the namespace),
    // so `require('events').EventEmitter` and destructuring both work.
    // Scoped to node_modules (our own src/ is ESM and already imports
    // builtins statically). The pg closure is what needs it
    // (pg, pg-pool, pgpass, split2, ...), but any bundled CJS file
    // with a static builtin require benefits the same way.
    const pgNodeBuiltins = [
      "events", "util", "util/types", "crypto", "dns", "tls", "net",
      "fs", "path", "stream", "string_decoder", "buffer", "os",
      "url", "querystring", "zlib", "https", "http", "assert",
      "constants", "child_process", "timers",
    ];
    const escaped = pgNodeBuiltins.map((b) =>
      b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
    const pgRequireRe = new RegExp(
      `require\\((['"])(${escaped.join("|")})\\1\\)`,
      "g",
    );
    const pgNodeId = (builtin) =>
      "__pgNode_" + builtin.replace(/[^a-zA-Z0-9]/g, "_");
    build.onLoad(
      { filter: /node_modules\/.*\.(cjs|mjs|js)$/ },
      async (args) => {
        const contents = await readFile(args.path, "utf8");
        const found = new Set();
        for (const m of contents.matchAll(pgRequireRe)) found.add(m[2]);
        if (found.size === 0) return undefined;
        const rewritten = contents.replace(
          pgRequireRe,
          (_match, _q, builtin) => pgNodeId(builtin),
        );
        const imports = [...found]
          .map((b) => `import * as ${pgNodeId(b)} from "node:${b}";`)
          .join("\n");
        return { contents: imports + "\n" + rewritten, loader: "js" };
      },
    );
  },
};

await esbuild.build({
  entryPoints: [path.join(stepDir, "src", "index.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  conditions: ["workerd"],
  outfile: path.join(stepDir, "dist", "index.js"),
  plugins: [plugin],
  logLevel: "info",
});
