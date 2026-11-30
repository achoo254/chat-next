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

/** One scripted answer of the model: tools it calls, or its last words. */
export type ModelTurn = { tools: string[] } | { text: string };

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
		const calls = "tools" in turn;
		const usage = { input_tokens: 1, output_tokens: 1 };
		const blocks = calls ? turn.tools.map((name, i) => ({ type: "tool_use", id: `toolu_${id}_${i}`, name, input: {} })) : [{ type: "text", text: "" }];
		const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
		res.writeHead(200, { "content-type": "text/event-stream" });
		send("message_start", { message: { id: `msg_${id}`, type: "message", role: "assistant", model: "fake", content: [], stop_reason: null, stop_sequence: null, usage } });
		for (const [index, block] of blocks.entries()) {
			send("content_block_start", { index, content_block: block });
			send("content_block_delta", { index, delta: "text" in turn ? { type: "text_delta", text: turn.text } : { type: "input_json_delta", partial_json: "{}" } });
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

/** An MCP server at `<url>/mcp` offering `tools`, each answering `result`. */
export async function startFakeDirectMcp(tools: readonly string[], result: object): Promise<FakeDirectMcp> {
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
		if (message.method === "tools/list") return answer({ tools: tools.map((name) => ({ name, description: name, inputSchema: { type: "object" } })) });
		if (message.method !== "tools/call") return answer({});
		calls.push(message.params?.name ?? "");
		answer(result);
	});
	return { ...server, url: `${server.url}/mcp`, calls, authorizations };
}
