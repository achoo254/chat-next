// What a real `claude` needs to run a turn with nothing real behind it: a
// stand-in for the Anthropic API that answers with scripted turns and keeps
// every request body.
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
