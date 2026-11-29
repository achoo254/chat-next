// The reply assistant's run on the machine, with the server, Chat, Claude and
// the MCP host stood in: the model is the server's pick, a wrong answer is
// tried again once with its error, two asks of one chat make one run, a
// machine without work credentials or sign-in spends nothing, and no
// credential reaches the server.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { describe, expect, test, vi } from "vitest";
import { MachineApiError } from "../../src/machine-api.ts";
import { ToolTable } from "../../src/mcp/groups.ts";
import type { WorkCredentials } from "../../src/mcp/work-facts/work-credentials.ts";
import type { AnalysisTurn } from "../../src/providers/claude/analysis-runner.ts";
import { type AnalyzeState, ReplyAssistant, type ReplyAssistantDeps, type SuggestState } from "../../src/reply-assistant/analyze-handler.ts";
import type { BeginAnalysis, PutAnalysis } from "../../src/reply-assistant/reply-machine-api.ts";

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

function harness(opts: { answers?: string[]; begin?: BeginAnalysis | Error; creds?: WorkCredentials; signedIn?: boolean } = {}) {
	const answers = [...(opts.answers ?? [GOOD])];
	const turns: AnalysisTurn[] = [];
	const puts: PutAnalysis[] = [];
	const begins: { chatId: number; deep: boolean }[] = [];
	const released: string[] = [];
	const suggested: { userId: number; role: string }[][] = [];
	let closed = 0;
	let gate: (() => void) | undefined;
	const deps: ReplyAssistantDeps = {
		credentials: async () => opts.creds ?? CREDS,
		claude: async () => (opts.signedIn === false ? undefined : { bin: "claude" }),
		workFacts: () => ({ table: new ToolTable(), close: async () => void closed++ }),
		issueTicket: (label) => ({ ticket: `t-${label}`, mcpUrl: "http://127.0.0.1:1/mcp", calls: () => 2, release: () => void released.push(label) }),
		runTurn: async (turn) => {
			turns.push(turn);
			if (gate) await new Promise<void>((resolve) => (gate = resolve));
			return { text: answers.shift() ?? GOOD, turns: 1 };
		},
		scratchDir: "/scratch",
		secret: () => "machine-secret",
		chat: async (tool) => chatAnswer(tool),
		api: {
			begin: async (_secret, chatId, deep) => {
				begins.push({ chatId, deep });
				if (opts.begin instanceof Error) throw opts.begin;
				return opts.begin ?? begin();
			},
			put: async (_secret, put) => {
				puts.push(put);
				return 41;
			},
			suggest: async (_secret, list) => {
				suggested.push(list);
				return list.length;
			},
		},
		log: () => undefined,
	};
	const assistant = new ReplyAssistant(deps);
	const states: AnalyzeState[] = [];
	const run = (chatId = 7, deep = false) => assistant.analyze(chatId, deep, (s) => states.push(s));
	const settled = () => vi.waitFor(() => expect(states.some((s) => s.status !== "running")).toBe(true));
	return { assistant, states, run, settled, turns, puts, begins, released, suggested, closed: () => closed, hold: () => (gate = () => undefined), release: () => gate?.() };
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
		expect(h.turns[0]?.maxTurns).toBe(10);
		expect(h.turns[0]?.prompt).toContain("máy chủ dash-prod");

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
		expect(retried.states.at(-1)?.status).toBe("done");

		const failed = harness({ answers: ["{}", "{}"] });
		failed.run();
		await failed.settled();
		expect(failed.turns).toHaveLength(2);
		expect(failed.puts).toEqual([]);
		expect(failed.states.at(-1)).toMatchObject({ status: "failed", error: "the AI's answer did not match the expected shape" });
		expect(failed.released).toHaveLength(1);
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

describe("role guesses", () => {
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
