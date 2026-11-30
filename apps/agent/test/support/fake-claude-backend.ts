// What a real `claude` needs to run a turn with nothing real behind it: a
// stand-in for the Anthropic API that answers with scripted turns and keeps
// every request body, and a stand-in for an MCP server claude calls itself.
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface LoopbackServer {
	url: string;
	close(): void;
}

export async function serveLoopback(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void): Promise<LoopbackServer> {
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
		req.on("end", () => handler(req, body, res));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	};
}

/** A tool the model calls, with its input ({} when only named). */
export type ModelCall = string | { name: string; input: object };
/** One scripted answer of the model: tools it calls, its last words, or the API's refusal. */
export type ModelTurn = { tools: ModelCall[] } | { text: string } | { status: number; message: string };

export interface FakeAnthropicApi extends LoopbackServer {
	/** Every request's path and body. */
	requests: { path: string; body: string }[];
}

export async function startFakeAnthropicApi(script: readonly ModelTurn[]): Promise<FakeAnthropicApi> {
	const requests: FakeAnthropicApi["requests"] = [];
	let next = 0;
	const server = await serveLoopback((req, body, res) => {
		const path = (req.url ?? "").split("?")[0] ?? "";
		requests.push({ path, body });
		if (path !== "/v1/messages") return void res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
		const turn = script[Math.min(next, script.length - 1)] ?? { text: "" };
		const id = next++;
		if ("status" in turn) {
			const error = { type: "invalid_request_error", message: turn.message };
			return void res.writeHead(turn.status, { "content-type": "application/json", "x-should-retry": "false" }).end(JSON.stringify({ type: "error", error }));
		}
		const called = "tools" in turn ? turn.tools.map((call) => (typeof call === "string" ? { name: call, input: {} } : call)) : [];
		const calls = called.length > 0;
		const usage = { input_tokens: 1, output_tokens: 1 };
		const blocks = calls ? called.map(({ name }, i) => ({ type: "tool_use", id: `toolu_${id}_${i}`, name, input: {} })) : [{ type: "text", text: "" }];
		const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
		res.writeHead(200, { "content-type": "text/event-stream" });
		send("message_start", { message: { id: `msg_${id}`, type: "message", role: "assistant", model: "fake", content: [], stop_reason: null, stop_sequence: null, usage } });
		for (const [index, block] of blocks.entries()) {
			send("content_block_start", { index, content_block: block });
			send("content_block_delta", { index, delta: "text" in turn ? { type: "text_delta", text: turn.text } : { type: "input_json_delta", partial_json: JSON.stringify(called[index]?.input ?? {}) } });
			send("content_block_stop", { index });
		}
		send("message_delta", { delta: { stop_reason: calls ? "tool_use" : "end_turn", stop_sequence: null }, usage });
		send("message_stop", {});
		res.end();
	});
	return { ...server, requests };
}

export interface FakeDirectMcp extends LoopbackServer {
	/** The tools it ran, in order. */
	calls: string[];
	/** The Authorization header of each request. */
	authorizations: string[];
}

export interface FakeTool {
	name: string;
	description: string;
	inputSchema: object;
}

/** `total` tools the size of a real server's (schemas of 1,000 to 5,500 characters): the named ones, then others. */
export function realisticTools(names: readonly string[], total: number): FakeTool[] {
	const verbs = ["create", "update", "delete", "restart", "deploy", "list", "get"];
	const others = Array.from({ length: Math.max(0, total - names.length) }, (_, i) => `${verbs[i % verbs.length] ?? ""}_thing_${i}`);
	return [...names, ...others].map((name, i) => {
		const size = 1000 + ((i * 977) % 4500);
		const properties: Record<string, object> = {};
		for (let k = 0; JSON.stringify({ type: "object", properties }).length < size; k++) properties[`field_${k}`] = { type: "string", description: "A field of the tool, to keep only what matches it in the system the server runs." };
		return { name, description: `${name}: ${"what the tool is for, in the words of its server. ".repeat(5)}`, inputSchema: { type: "object", properties } };
	});
}

/** An MCP server at `<url>/mcp` offering `tools`, each answering `result`. */
export async function startFakeDirectMcp(tools: readonly (string | FakeTool)[], result: object): Promise<FakeDirectMcp> {
	const calls: string[] = [];
	const authorizations: string[] = [];
	const server = await serveLoopback((req, body, res) => {
		if (req.url !== "/mcp") return void res.writeHead(404).end();
		if (req.method !== "POST") return void res.writeHead(405).end();
		authorizations.push(req.headers.authorization ?? "");
		const message = JSON.parse(body) as { id?: number; method: string; params?: { name?: string; protocolVersion?: string } };
		if (message.id === undefined) return void res.writeHead(202).end();
		const answer = (value: object) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: value }));
		if (message.method === "initialize") return answer({ protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } });
		if (message.method === "tools/list") return answer({ tools: tools.map((tool) => (typeof tool === "string" ? { name: tool, description: tool, inputSchema: { type: "object" } } : tool)) });
		if (message.method !== "tools/call") return answer({});
		calls.push(message.params?.name ?? "");
		answer(result);
	});
	return { ...server, url: `${server.url}/mcp`, calls, authorizations };
}
