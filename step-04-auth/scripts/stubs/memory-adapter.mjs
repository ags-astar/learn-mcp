// Stub for @better-auth/memory-adapter, used only by the custom build
// (scripts/build.mjs). better-auth dynamically imports the memory adapter
// when NO database adapter is passed. This Worker always passes a
// drizzleAdapter function as `database`, so that branch never runs.
// The stub exists only so esbuild does not pull the real adapter's module
// graph into lazy `__esm` initializers (which breaks zod at startup).
// If this is ever called, it fails loudly instead of silently misbehaving.
export function memoryAdapter() {
  throw new Error(
    "memory-adapter is stubbed out in the step-04 build: this Worker always passes a drizzleAdapter, so the in-memory adapter branch is unreachable.",
  );
}
