// A run of `claude -p` that hears its prompt only once every MCP server it
// reaches itself is connected. Claude Code writes what a server that failed to
// connect answered into its first request, where no hook can filter it, and
// waits long for one that hangs. So claude starts in its stream-json mode
// with no message, is asked for its servers' status (`mcp_status`, as the
// Agent SDK asks it), and gets the prompt when they are all connected, in the
// same process. Otherwise its input ends: it leaves on its own, with no
// request made and nothing spent, and the servers that are not connected are
// named. It also waits for tunelo's own server (`own`), whose tools the first
// request must hold, but that one is never left out. It is left to leave by itself, as it may be saving a renewed
// sign-in; it is killed only when it stays too long.
//
// Checked with Claude Code 2.1.330 to 2.1.332. Its output may hold the chat:
// only its final result is kept.
import { killClaude, startClaude } from "./start-claude.ts";
import { TurnFailed } from "./turn-failure.ts";

/** How long the servers may take to connect. */
export const CONNECT_TIMEOUT_MS = 10_000;
const STATUS_POLL_MS = 250;
/** How long claude may take to leave once its input ended. */
const LEAVE_MS = 5_000;
/** Of one line: a status lists every tool of every server, with its description. */
const MAX_LINE_CHARS = 32 * 1024 * 1024;

export interface GatedRun {
	bin: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	prompt: string;
	timeoutMs: number;
	/** The servers to wait for, by their names in the MCP config. */
	servers: readonly string[];
	/** tunelo's own server there: waited for too, and the turn fails with "mcp-off" without it. */
	own: string;
	connectTimeoutMs?: number;
}

/** Some servers did not connect: the turn ended before any request. */
export class ServersUnavailable extends TurnFailed {
	constructor(readonly servers: readonly string[]) {
		super("direct-unavailable");
	}
}

/** The arguments that make claude read and write stream-json, in place of an output format of their own. */
export const GATED_ARGS = ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Each server's status in claude's answer to mcp_status; undefined when the answer is no such list. */
function statusesOf(message: Record<string, unknown>): Map<string, unknown> | undefined {
	const { mcpServers } = record(record(message.response).response);
	if (!Array.isArray(mcpServers)) return undefined;
	return new Map(mcpServers.map(record).map((server) => [String(server.name), server.status]));
}

/** Claude's final result, as its stream gives it. */
export function runGated(run: GatedRun): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const claude = startClaude(run.bin, run.args, run.cwd, run.env);
		const { child, stdin, stdout } = claude;
		const connectMs = run.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
		const connectBy = Date.now() + connectMs;
		let outcome: { result: unknown } | { failure: TurnFailed } | undefined;
		let sent = false;
		let buffered = "";
		let poll: ReturnType<typeof setTimeout> | undefined;
		let leave: ReturnType<typeof setTimeout> | undefined;

		const send = (message: object) => stdin.write(`${JSON.stringify(message)}\n`);
		const askStatus = () => send({ type: "control_request", request_id: "servers", request: { subtype: "mcp_status" } });
		/** Not waiting for its "close": a process claude started may hold its output open for long. */
		const kill = () => {
			killClaude(claude);
			finish(new TurnFailed("claude-exit"));
		};
		/** The first outcome stands; claude then leaves. */
		const end = (first: NonNullable<typeof outcome>) => {
			outcome ??= first;
			clearTimeout(poll);
			stdin.end();
			leave ??= setTimeout(kill, LEAVE_MS);
		};
		const timer = setTimeout(() => {
			outcome ??= { failure: sent ? new TurnFailed("claude-timeout") : new ServersUnavailable(run.servers) };
			kill();
		}, run.timeoutMs);

		// Past the servers' own bound: claude did not even say how they are.
		const unheard = setTimeout(() => {
			if (!sent) end({ failure: new ServersUnavailable(run.servers) });
		}, connectMs + LEAVE_MS);

		const onStatus = (message: Record<string, unknown>) => {
			if (sent || outcome) return;
			const statuses = statusesOf(message);
			// An answer that cannot be read says nothing about any server: none is trusted.
			if (!statuses) return end({ failure: new ServersUnavailable(run.servers) });
			const unconnected = [...run.servers, run.own].filter((name) => statuses.get(name) !== "connected");
			if (unconnected.length === 0) {
				sent = true;
				return void send({ type: "user", message: { role: "user", content: run.prompt }, parent_tool_use_id: null, session_id: "" });
			}
			const waiting = unconnected.some((name) => !statuses.has(name) || statuses.get(name) === "pending");
			if (waiting && Date.now() < connectBy) poll = setTimeout(askStatus, STATUS_POLL_MS);
			else {
				const others = unconnected.filter((name) => name !== run.own);
				end({ failure: others.length > 0 ? new ServersUnavailable(others) : new TurnFailed("mcp-off") });
			}
		};
		const onLine = (line: string) => {
			let message: Record<string, unknown>;
			try {
				message = record(JSON.parse(line));
			} catch {
				return;
			}
			if (message.type === "control_response") onStatus(message);
			else if (message.type === "result") end({ result: message });
		};

		stdout.setEncoding("utf8").on("data", (chunk: string) => {
			const lines = (buffered + chunk).split("\n");
			buffered = lines.pop() ?? "";
			for (const line of lines) onLine(line);
			if (buffered.length > MAX_LINE_CHARS) {
				buffered = "";
				end({ failure: new TurnFailed("claude-output") });
			}
		});
		const finish = (otherwise: TurnFailed) => {
			for (const t of [timer, unheard, poll, leave]) clearTimeout(t);
			const last = outcome ?? { failure: otherwise };
			if ("result" in last) resolve(last.result);
			else reject(last.failure);
		};
		child.on("error", () => finish(new TurnFailed("claude-start")));
		child.on("close", () => finish(new TurnFailed("claude-exit")));
		askStatus();
	});
}
