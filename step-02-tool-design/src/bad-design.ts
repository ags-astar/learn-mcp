// ---------------------------------------------------------------------------
// DELIBERATELY BAD TOOL DESIGN — do not import this file.
//
// This is the "before" in the step-02 comparison: the same job as
// create_note, designed the way a tool must NOT be designed. It is kept in
// a separate file and never registered on the server (index.ts does not
// import it), so the live server only exposes the well-designed tools.
// See DESIGN_COMPARISON.md for why each flaw below makes the model call it
// wrong more often.
// ---------------------------------------------------------------------------

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Flaw 1: a vague name. "do_stuff" says nothing about notes, customers or
// saving, so a client that searches tools by the words in the user's
// request ("save a note about Karachi Foods") never surfaces it.
const badInput = z.object({
	// Flaw 2: a loose schema. Everything is optional and untyped, so the
	// model can call it with anything — or nothing — and the call still
	// "succeeds". Nothing fails early, so bad calls only surface later,
	// as wrong behaviour the user sees.
	input: z.string().optional(),
	extra: z.unknown().optional(),
	data: z.unknown().optional(),
});

export function registerBadTool(server: McpServer) {
	server.registerTool(
		"do_stuff",
		{
			// Flaw 3: no description at all. The model has nothing to read
			// to decide when this tool is the right one — or what it does.
			description: "",
			inputSchema: badInput,
			// Flaw 4: no output schema and no annotations, so the host
			// cannot tell what comes back or whether the call changes data.
		},
		async ({ input, extra, data }) => {
			// Flaw 5: unstructured text only, and a silent fallback that
			// hides the mistake instead of reporting it.
			const text = input ?? "done";
			void extra;
			void data;
			return { content: [{ type: "text", text }] };
		},
	);
}
