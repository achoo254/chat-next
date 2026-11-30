// The reply assistant's run on the machine, with the server, Chat, Claude and
// the MCP host stood in: the model is the server's pick, a wrong answer is
// tried again once with its error and a call budget of its own, two asks of
// one chat for the same make one run and others follow it, a machine without
// work credentials or sign-in spends nothing, the whole run has a deadline,
// and no credential reaches the server, no content the log.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MachineApiError } from "../../src/machine-api.ts";
import { ToolTable } from "../../src/mcp/groups.ts";
import type { WorkCredentials } from "../../src/mcp/work-facts/work-credentials.ts";
import type { AnalysisTurn } from "../../src/providers/claude/analysis-runner.ts";
import { ServersUnavailable } from "../../src/providers/claude/gated-run.ts";
import { TurnFailed } from "../../src/providers/claude/turn-failure.ts";
import { type AnalyzeState, ReplyAssistant, type ReplyAssistantDeps, type SuggestState } from "../../src/reply-assistant/analyze-handler.ts";
import type { BeginAnalysis, PutAnalysis } from "../../src/reply-assistant/reply-machine-api.ts";
import { RUN_DEADLINE_MS } from "../../src/reply-assistant/run-deadline.ts";

// A stand-in put together here, so no token-shaped text sits in the source.
const GITLAB_TOKEN = ["glpat", "NeverSentToTheServer"].join("-");

const GOOD = JSON.stringify({
	asker: { user_id: 22, name: "Lan", role: "đồng nghiệp" },
	intent: { need: "Hỏi tiến độ MR", subtext: "" },
	context: { summary: "Đang chờ review" },
	facts: [{ text: "MR !12 đã merge", source: "gitlab", ref: "!12", url: "https://gitlab.example.com/acme/app/-/merge_requests/12" }],
	missing_sources: [],
	drafts: [{ text: "Đã merge rồi em nhé", tone: "ngắn" }, { text: "MR !12 merge sáng nay, em kiểm tra giúp anh", tone: "chi tiết" }],
	open_items: [{ user_id: "22", text: "Kiểm tra bản build", direction: "they_owe", due_at: "2026-12-01T10:00:00Z" }, { user_id: "99", text: "x", direction: "owner_owes" }],
	profile_updates: [{ user_id: 22, ai_summary: "Làm cùng dự án", ai_topics: ["MR"] }],
});

function begin(over: Partial<BeginAnalysis> = {}): BeginAnalysis {
	return {
		runId: 5, fromSeq: 0, throughSeq: 3, pendingSeqs: [3], private: true, peerUserId: 22,
		profiles: [{ userId: 22, displayName: "Lan", addressForm: "em", role: "colleague", department: "", projects: [], notes: "", aiSummary: "", aiTopics: [] }],
		openItems: [], voiceExamples: [], inboxLevel: "", opus: false, runsLeft: 10, opusRunsLeft: 2, ...over,
	};
}

const CREDS: WorkCredentials = { folder: "/creds", error: "", ready: true, status: [], sources: { gitlab: { baseUrl: "https://gitlab.example.com", token: GITLAB_TOKEN, projects: ["acme/app"] }, onedash: [], onedashDirect: [], localRepos: [] } };

function chatAnswer(tool: string): CallToolResult {
	const value =
		tool === "get_me"
			? { user: { id: "11", name: "Me" } }
			: tool === "get_chat"
				? { chat: { id: 7, title: "Lan" } }
				: { messages: [{ seq: "3", from_id: "22", text: "MR xong chưa anh?", date: "1764000000" }], users: [{ id: "22", name: "Lan" }] };
	return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function harness(opts: { answers?: (string | Error)[]; begin?: BeginAnalysis | Error; creds?: WorkCredentials; signedIn?: boolean; version?: string; chat?: ReplyAssistantDeps["chat"]; put?: Error } = {}) {
	const answers: (string | Error)[] = [...(opts.answers ?? [GOOD])];
	const tickets: { direct: readonly string[]; released: boolean }[] = [];
	const logs: string[] = [];
	const turns: AnalysisTurn[] = [];
	const puts: PutAnalysis[] = [];
	const begins: { chatId: number; deep: boolean }[] = [];
	const released: string[] = [];
	const suggested: { userId: number; role: string }[][] = [];
	let closed = 0;
	let gate: (() => void) | undefined;
	const deps: ReplyAssistantDeps = {
		credentials: async () => opts.creds ?? CREDS,
		claude: async () => (opts.signedIn === false ? undefined : { bin: "claude", version: opts.version ?? "2.1.332" }),
		workFacts: () => ({ table: new ToolTable(), close: async () => void closed++ }),
		issueTicket: (label, _table, direct) => {
			const issued = { direct, released: false };
			tickets.push(issued);
			const release = () => {
				issued.released = true;
				released.push(label);
			};
			return { ticket: `t-${tickets.length}`, mcpUrl: "http://127.0.0.1:1/mcp", calls: () => 2, release };
		},
		runTurn: async (turn) => {
			turns.push(turn);
			if (gate) await new Promise<void>((resolve) => (gate = resolve));
			const answer = answers.shift() ?? GOOD;
			if (answer instanceof Error) throw answer;
			return { text: answer, turns: 1 };
		},
		scratchDir: "/scratch",
		secret: () => "machine-secret",
		chat: opts.chat ?? (async (tool) => chatAnswer(tool)),
		api: {
			begin: async (_secret, chatId, deep) => {
				begins.push({ chatId, deep });
				if (opts.begin instanceof Error) throw opts.begin;
				return opts.begin ?? begin();
			},
			put: async (_secret, put) => {
				if (opts.put) throw opts.put;
				puts.push(put);
				return 41;
			},
			suggest: async (_secret, list) => {
				suggested.push(list);
				return list.length;
			},
		},
		log: (line) => void logs.push(line),
	};
	const assistant = new ReplyAssistant(deps);
	const states: AnalyzeState[] = [];
	const run = (chatId = 7, deep = false) => assistant.analyze(chatId, deep, (s) => states.push(s));
	const settled = () => vi.waitFor(() => expect(states.some((s) => s.status !== "running")).toBe(true));
	return { assistant, states, run, settled, tickets, logs, turns, puts, begins, released, suggested, closed: () => closed, hold: () => (gate = () => undefined), release: () => gate?.() };
}

describe("a reply analysis", () => {
	test.each([
		{ why: "deep asked, the strong model allowed", deep: true, opus: true, model: "opus" },
		{ why: "the boss waits (the server's pick)", deep: false, opus: true, model: "opus" },
		{ why: "the chat is at NOW (the server's pick)", deep: false, opus: true, model: "opus" },
		{ why: "an ordinary chat", deep: false, opus: false, model: "sonnet" },
		{ why: "deep asked, the strong model's cap spent", deep: true, opus: false, model: "sonnet" },
	])("runs the model the server picked: $why", async ({ deep, opus, model }) => {
		const h = harness({ begin: begin({ opus }) });
		h.run(7, deep);
		await h.settled();
		expect(h.begins).toEqual([{ chatId: 7, deep }]);
		expect(h.turns[0]?.model).toBe(model);
		expect(h.states.at(-1)).toMatchObject({ status: "done", analysisId: 41, model });
	});

	test("stores the result with the profile updates and open items of kept people only, and no credential", async () => {
		const h = harness();
		h.run();
		await h.settled();
		const put = h.puts[0];
		expect(put).toMatchObject({ runId: 5, chatId: 7, throughSeq: 3, model: "sonnet" });
		expect(put?.openItems).toEqual([{ userId: 22, text: "Kiểm tra bản build", direction: "they_owe", dueAt: Date.UTC(2026, 11, 1, 10) / 1000 }]);
		// The drafts answer the newest waiting message when the AI names none.
		expect(JSON.parse(put?.resultJson ?? "{}")).toMatchObject({ asker: { user_id: "22" }, intent: { need: "Hỏi tiến độ MR" }, reply_to_seq: 3 });
		expect(put?.profileUpdates).toEqual([{ userId: 22, aiSummary: "Làm cùng dự án", aiTopics: ["MR"] }]);
		expect(JSON.parse(put?.resultJson ?? "{}")).not.toHaveProperty("profile_updates");
		expect(JSON.stringify(h.puts)).not.toContain(GITLAB_TOKEN);
		expect(h.turns[0]?.prompt).toContain("[seq 3 · CHỜ TRẢ LỜI]");
		expect(h.turns[0]?.prompt).not.toContain(GITLAB_TOKEN);
		expect(h.released).toHaveLength(1);
		expect(h.closed()).toBe(1);
	});

	test("hands claude the OneDash servers it reaches with its own sign-in, with a bound on its turns", async () => {
		const h = harness({ creds: { ...CREDS, sources: { ...CREDS.sources, onedashDirect: [{ name: "dash-prod", url: "https://dash.example.com/mcp" }] } } });
		h.run();
		await h.settled();
		expect(h.turns[0]?.direct).toEqual([{ name: "dash-prod", url: "https://dash.example.com/mcp" }]);
		// Three more than without them: a search for tools is a turn too.
		expect(h.turns[0]?.maxTurns).toBe(13);
		expect(h.turns[0]?.prompt).toContain("máy chủ dash-prod");
		expect(h.turns[0]?.prompt).toContain("«select:mcp__dash-prod__list_hosts»");

		const none = harness();
		none.run();
		await none.settled();
		expect(none.turns[0]?.direct).toBeUndefined();
		expect(none.turns[0]?.maxTurns).toBe(10);
	});

	test("tries once more with the error when the answer has the wrong shape, then gives up", async () => {
		const retried = harness({ answers: ["not json", GOOD] });
		retried.run();
		await retried.settled();
		expect(retried.turns).toHaveLength(2);
		expect(retried.turns[1]?.prompt).toContain("không đúng mẫu JSON");
		// The second try has a ticket, and so a call budget, of its own; each ends with its try.
		expect(retried.turns.map((t) => t.ticket)).toEqual(["t-1", "t-2"]);
		expect(retried.tickets.every((t) => t.released)).toBe(true);
		expect(retried.logs.at(-1)).toContain("4 tool calls, 2 tries");
		expect(retried.states.at(-1)?.status).toBe("done");

		const failed = harness({ answers: ["{}", "{}"] });
		failed.run();
		await failed.settled();
		expect(failed.turns).toHaveLength(2);
		expect(failed.puts).toEqual([]);
		expect(failed.states.at(-1)).toMatchObject({ status: "failed", error: "the AI's answer did not match the expected shape" });
		expect(failed.released).toHaveLength(2);
	});

	test("runs once for two asks of the same chat, and both devices hear the end", async () => {
		const h = harness();
		h.hold();
		const other: AnalyzeState[] = [];
		h.run();
		await vi.waitFor(() => expect(h.turns).toHaveLength(1));
		h.assistant.analyze(7, false, (s) => other.push(s));
		expect(other).toEqual([expect.objectContaining({ status: "running", model: "sonnet" })]);
		h.release();
		await h.settled();
		await vi.waitFor(() => expect(other.at(-1)?.status).toBe("done"));
		expect(h.begins).toHaveLength(1);
		expect(h.turns).toHaveLength(1);
	});

	test("a deeper ask during a run gets its own run after it, once, and every device hears the end of its run", async () => {
		const h = harness();
		h.hold();
		const deep: AnalyzeState[][] = [[], []];
		h.run(7, false);
		await vi.waitFor(() => expect(h.turns).toHaveLength(1));
		for (const states of deep) h.assistant.analyze(7, true, (s) => states.push(s));
		// A device that is gone never keeps the others from hearing.
		h.assistant.analyze(7, true, () => {
			throw new Error("closed");
		});
		expect(deep.map((states) => states.at(-1)?.status)).toEqual(["running", "running"]);
		expect(h.begins).toEqual([{ chatId: 7, deep: false }]);
		h.release();
		await vi.waitFor(() => expect(h.turns).toHaveLength(2));
		expect(h.states.at(-1)?.status).toBe("done");
		expect(deep.map((states) => states.at(-1)?.status)).toEqual(["running", "running"]);
		h.release();
		await vi.waitFor(() => expect(deep.map((states) => states.at(-1)?.status)).toEqual(["done", "done"]));
		expect(h.begins).toEqual([{ chatId: 7, deep: false }, { chatId: 7, deep: true }]);
		// The lane is free again.
		h.assistant.analyze(7, false, () => undefined);
		await vi.waitFor(() => expect(h.begins).toHaveLength(3));
	});

	test("spends nothing without work credentials or a signed-in Claude", async () => {
		const noCreds = harness({ creds: { ...CREDS, ready: false, error: "no folder" } });
		noCreds.run();
		await noCreds.settled();
		expect(noCreds.states.at(-1)?.status).toBe("no-credentials");
		expect(noCreds.begins).toEqual([]);

		const signedOut = harness({ signedIn: false });
		signedOut.run();
		await signedOut.settled();
		expect(signedOut.states.at(-1)?.status).toBe("signed-out");
		expect(signedOut.begins).toEqual([]);
	});

	test.each([
		{ error: new MachineApiError("resource_exhausted", "reply_cap_reached: the day's cap is spent"), status: "cap-reached" },
		{ error: new MachineApiError("permission_denied", "chat_hidden_from_ai: hidden"), status: "not-allowed" },
		{ error: new MachineApiError("permission_denied", "chat_not_telegram: not telegram"), status: "not-allowed" },
		{ error: new MachineApiError("permission_denied", "no_work_credentials: none"), status: "no-credentials" },
	])("tells the device $status when the server refuses the run", async ({ error, status }) => {
		const h = harness({ begin: error });
		h.run();
		await h.settled();
		expect(h.states.at(-1)?.status).toBe(status);
		expect(h.turns).toEqual([]);
	});
});

describe("the servers claude reaches itself", () => {
	const DIRECT: WorkCredentials = { ...CREDS, sources: { ...CREDS.sources, onedashDirect: [{ name: "dash-prod", url: "https://dash.example.com/mcp" }] } };

	const missing = (h: ReturnType<typeof harness>): unknown => (JSON.parse(h.puts[0]?.resultJson ?? "{}") as { missing_sources?: unknown }).missing_sources;

	test.each(["claude-refused", "claude-start", "mcp-off"] as const)("are not the cause of %s: nothing is tried again", async (code) => {
		const h = harness({ creds: DIRECT, answers: [new TurnFailed(code), GOOD] });
		h.run();
		await h.settled();
		expect(h.turns).toHaveLength(1);
		expect(h.states.at(-1)?.status).toBe("failed");
	});

	test("a failure is tried again once, and only when there were any", async () => {
		const twice = harness({ creds: DIRECT, answers: [new TurnFailed("claude-error"), new TurnFailed("claude-error"), GOOD] });
		twice.run();
		await twice.settled();
		expect(twice.turns).toHaveLength(2);
		expect(twice.states.at(-1)?.status).toBe("failed");
		const none = harness({ answers: [new TurnFailed("claude-error"), GOOD] });
		none.run();
		await none.settled();
		expect(none.turns).toHaveLength(1);
	});

	test("those not connected are left out before anything is spent, then all of them, and the result names them", async () => {
		const three: WorkCredentials = { ...CREDS, sources: { ...CREDS.sources, onedashDirect: ["a", "b", "c"].map((n) => ({ name: `dash-${n}`, url: `https://${n}.example.com/mcp` })) } };
		const one = harness({ creds: three, answers: [new ServersUnavailable(["dash-b"]), "not json", GOOD] });
		one.run();
		await one.settled();
		expect(one.turns.map((t) => t.direct?.map((s) => s.name))).toEqual([["dash-a", "dash-b", "dash-c"], ["dash-a", "dash-c"], ["dash-a", "dash-c"]]);
		// Starting again is no try: the wrong answer still got its second one.
		expect(one.logs.at(-1)).toContain("2 tries");
		expect(missing(one)).toEqual(["OneDash dash-b"]);

		const more = harness({ creds: three, answers: [new ServersUnavailable(["dash-b"]), new ServersUnavailable(["dash-a"]), GOOD] });
		more.run();
		await more.settled();
		expect(more.turns.map((t) => t.direct?.length ?? 0)).toEqual([3, 2, 0]);
		expect(more.begins).toHaveLength(1);
		expect(missing(more)).toEqual(["OneDash dash-a", "OneDash dash-b", "OneDash dash-c"]);
		expect(more.tickets.every((t) => t.released)).toBe(true);
	});

	test.each(["unfiltered-answer", "claude-error", "claude-exit", "claude-output", "claude-empty", "claude-timeout"] as const)("a turn that failed with them (%s) is tried again without them, and the result names them", async (code) => {
		const h = harness({ creds: DIRECT, answers: [new TurnFailed(code), GOOD] });
		h.run();
		await h.settled();
		expect(h.states.at(-1)?.status).toBe("done");
		expect(h.turns.map((t) => t.direct?.length ?? 0)).toEqual([1, 0]);
		expect(h.tickets[0]?.direct).toContain("mcp__dash-prod__list_hosts");
		expect(h.tickets[1]?.direct).toEqual([]);
		expect(h.turns[1]?.prompt).toContain("Nguồn máy này không có: OneDash dash-prod.");
		expect(missing(h)).toEqual(["OneDash dash-prod"]);
		expect(h.begins).toHaveLength(1);
	});

	test.each(["2.1.329", "1.0.0", "unknown"])("are left out, and named missing, with a claude whose hooks are not known to hold (%s)", async (version) => {
		const h = harness({ creds: DIRECT, version });
		h.run();
		await h.settled();
		expect(h.turns[0]?.direct).toBeUndefined();
		expect(h.tickets[0]?.direct).toEqual([]);
		expect(h.turns[0]?.prompt).toContain("Nguồn máy này không có: OneDash dash-prod.");
	});
});

describe("a run that fails", () => {
	afterEach(() => void vi.useRealTimers());

	test.each([
		{ why: "an answer that is no JSON", opts: { answers: ["{bí mật của Lan}", "{bí mật của Lan}"] }, code: "bad-answer" },
		{ why: "claude's own error", opts: { answers: [new Error("bí mật của Lan")] }, code: "other" },
		{ why: "a server's message", opts: { put: new MachineApiError("internal", "bí mật của Lan") }, code: "server-internal" },
		{ why: "a server's odd code", opts: { put: new MachineApiError("bí mật của Lan", "x") }, code: "server-unknown" },
	])("logs a fixed code, never content: $why", async ({ opts, code }) => {
		const h = harness(opts);
		h.run();
		await h.settled();
		expect(h.logs).toHaveLength(1);
		expect(h.logs[0]).toContain(`(${code})`);
		expect(`${h.logs.join("")}${JSON.stringify(h.states)}`).not.toContain("bí mật");
	});

	test("says the answer did not fit when the server refuses its fields, not that the server is away", async () => {
		const h = harness({ put: new MachineApiError("invalid_argument", "profile_updates: ai_topics") });
		h.run();
		await h.settled();
		expect(h.states.at(-1)).toMatchObject({ status: "failed", error: "the AI's answer did not match the expected shape" });
	});

	test.each(["get_me", "get_chat", "get_messages"])("ends at the run's deadline when %s never answers", async (stuck) => {
		vi.useFakeTimers();
		const h = harness({ chat: async (tool) => (tool === stuck ? new Promise<never>(() => undefined) : chatAnswer(tool)) });
		h.run();
		await vi.advanceTimersByTimeAsync(RUN_DEADLINE_MS - 1);
		expect(h.states.at(-1)?.status).toBe("running");
		await vi.advanceTimersByTimeAsync(2);
		expect(h.states.at(-1)).toMatchObject({ status: "failed", error: "the AI took too long" });
		expect(h.turns).toEqual([]);
	});

	test("leaves the turn only the time the reads left", async () => {
		vi.useFakeTimers();
		const slow = async (tool: string) => {
			await new Promise((r) => setTimeout(r, 40_000));
			return chatAnswer(tool);
		};
		const h = harness({ chat: slow });
		h.run();
		await vi.advanceTimersByTimeAsync(125_000);
		expect(h.turns[0]?.timeoutMs).toBe(RUN_DEADLINE_MS - 120_000);
	});
});

describe("role guesses", () => {
	test("for another list wait their turn, one list at most, and no list is told another's end", async () => {
		const guess = (id: number) => JSON.stringify({ suggestions: [{ user_id: id, role: "boss" }] });
		const h = harness({ answers: [guess(22), guess(33)] });
		h.hold();
		const heard: Record<string, SuggestState[]> = { first: [], same: [], other: [], third: [] };
		const ask = (who: string, ids: number[]) => h.assistant.suggest(ids, (s) => heard[who]?.push(s));
		ask("first", [22, 23]);
		ask("same", [23, 22, 22]);
		ask("other", [33]);
		ask("third", [44]);
		expect(heard.third).toEqual([{ status: "failed", error: "other role guesses are running; try again in a minute" }]);
		await vi.waitFor(() => expect(h.turns).toHaveLength(1));
		h.release();
		await vi.waitFor(() => expect(heard.same?.at(-1)?.status).toBe("done"));
		expect(heard.first?.at(-1)?.status).toBe("done");
		expect(heard.other?.at(-1)?.status).toBe("running");
		await vi.waitFor(() => expect(h.turns).toHaveLength(2));
		h.release();
		await vi.waitFor(() => expect(heard.other?.at(-1)?.status).toBe("done"));
		expect(h.suggested).toEqual([[{ userId: 22, role: "boss" }], [{ userId: 33, role: "boss" }]]);
	});

	test("without a candidate fail at once", () => {
		const states: SuggestState[] = [];
		harness().assistant.suggest([0, -1], (s) => states.push(s));
		expect(states).toEqual([{ status: "failed", error: "no candidate to guess" }]);
	});


	test("store the known guesses of the asked candidates only", async () => {
		const answer = JSON.stringify({ suggestions: [{ user_id: 22, role: "boss" }, { user_id: 23, role: "unknown" }, { user_id: 99, role: "family" }] });
		const h = harness({ answers: [answer] });
		const states: SuggestState[] = [];
		h.assistant.suggest([22, 23], (s) => states.push(s));
		await vi.waitFor(() => expect(states.at(-1)?.status).toBe("done"));
		expect(h.suggested).toEqual([[{ userId: 22, role: "boss" }]]);
		expect(h.turns[0]?.model).toBe("sonnet");
	});
});
