import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// One z.object(...) per tool input. SDK v2 deprecates passing a bare shape
// such as { name: z.string() }, so every schema is wrapped in z.object().

const greetInput = z.object({
	name: z
		.string()
		.min(1)
		.max(200)
		.describe("The name of the person to greet"),
});

const greetOutput = z.object({
	greeting: z.string().describe("The greeting text"),
});

const getTimeInput = z.object({
	timezone: z
		.string()
		.describe(
			"An IANA timezone, for example Asia/Karachi or Europe/London. Defaults to UTC when omitted.",
		)
		.optional(),
});

const getTimeOutput = z.object({
	time: z.string().describe("The formatted current date and time"),
	timezone: z.string().describe("The IANA timezone the time is shown in"),
});

/**
 * Build a fresh MCP server for one request. The factory runs on every
 * request, so no request state is ever shared between calls — this is what
 * makes the server stateless (see test/stateless.test.ts).
 */
function createServer(): McpServer {
	const server = new McpServer(
		{ name: "learn-mcp-step-01", version: "0.1.0" },
		{
			instructions:
				"A minimal hello-world MCP server for Stockroom. Use greet to say hello to someone by name, and get_time to read the current time, optionally in a named IANA timezone.",
		},
	);

	server.registerTool(
		"greet",
		{
			description:
				"Greet a person by name with a friendly hello. Use this whenever someone asks to be greeted.",
			inputSchema: greetInput,
			outputSchema: greetOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ name }) => {
			const greeting = `Hello, ${name}!`;
			return {
				content: [{ type: "text", text: greeting }],
				structuredContent: { greeting },
			};
		},
	);

	server.registerTool(
		"get_time",
		{
			description:
				"Return the current date and time, optionally in an IANA timezone. Use this whenever someone asks what time it is.",
			inputSchema: getTimeInput,
			outputSchema: getTimeOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ timezone }) => {
			const tz = timezone ?? "UTC";
			const now = new Date();
			try {
				const text = new Intl.DateTimeFormat("en-GB", {
					dateStyle: "full",
					timeStyle: "long",
					timeZone: tz,
				}).format(now);
				return {
					content: [{ type: "text", text: `The current time is ${text} (${tz}).` }],
					structuredContent: { time: text, timezone: tz },
				};
			} catch {
				return {
					content: [
						{
							type: "text",
							text: `Unknown timezone: ${tz}. Try an IANA name such as Asia/Karachi or Europe/London.`,
						},
					],
					isError: true,
				};
			}
		},
	);

	return server;
}

// The handler is created once, when the Worker starts. It holds no request
// data: for every request it calls createServer() above, which builds a fresh
// McpServer, registers the tools and answers that one request.
const handler = createMcpHandler(createServer);

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext) {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
