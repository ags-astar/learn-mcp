// Stub for better-auth's generic kysely adapter, used only by the custom
// build (scripts/build.mjs). better-auth dynamically imports it when the
// `database` option is a Kysely instance or a connection string (a
// direct-database config). This Worker always passes a drizzleAdapter
// function as `database`, so that branch never runs. The stub exists only
// so esbuild does not pull the adapter's module graph into lazy `__esm`
// initializers (which breaks zod at startup). If this is ever called, it
// fails loudly instead of silently misbehaving.
export function createKyselyAdapter() {
  throw new Error(
    "kysely-adapter is stubbed out in the step-05 build: this Worker always passes a drizzleAdapter function, so the direct-database branch is unreachable.",
  );
}

export function kyselyAdapter() {
  throw new Error(
    "kysely-adapter is stubbed out in the step-05 build: this Worker always passes a drizzleAdapter function, so the direct-database branch is unreachable.",
  );
}
