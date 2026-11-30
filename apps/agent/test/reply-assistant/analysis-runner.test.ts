// The read-only turn's claude: no built-in tool, no setting source, no memory,
// only tunelo's MCP with the named read tools, hooks for the direct servers,
// an empty working folder, nothing secret on its command line or on disk;
// its JSON result read back, failures as fixed codes; and the stored analysis
// held to the server's rules and bounds.
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { forgetSecrets, rememberSecret } from "../../src/mcp/redact.ts";
import { TOOL_SEARCH } from "../../src/mcp/read-only-hooks.ts";
import { type AnalysisTurn, analysisAgents, analysisArgs, analysisMcpConfig, answerOf, directToolNames, loadsToolsOnDemand, runAnalysisTurn } from "../../src/providers/claude/analysis-runner.ts";
import { ServersUnavailable } from "../../src/providers/claude/gated-run.ts";
import { TurnFailed } from "../../src/providers/claude/turn-failure.ts";
import { ONEDASH_READ_TOOLS } from "../../src/mcp/work-facts/onedash-read-proxy.ts";
import { PUT_MAX_BYTES, RESULT_JSON_MAX_BYTES, jsonbTextBytes, putOf, replyToSeqOf, withMissing } from "../../src/reply-assistant/analysis-result.ts";
import { type AnalysisResult, MAX_DUE_AT, analysisResultSchema, validate } from "../../src/reply-assistant/analysis-schema.ts";
import { type BeginAnalysis, putBody } from "../../src/reply-assistant/reply-machine-api.ts";
import { readOnlyExposedNames } from "../../src/mcp/read-only-scope.ts";

describe("the turn's claude", () => {
	const args = analysisArgs("sonnet", "/tmp/mcp.json", ["chat_get_messages", "workfacts_gitlab_get_mr"], 10);

	test("has no built-in tool, no setting source and only tunelo's MCP", () => {
		const value = (flag: string) => args[args.indexOf(flag) + 1];
		expect(value("--tools")).toBe("");
		expect(value("--setting-sources")).toBe("");
		expect(args).toContain("--strict-mcp-config");
		expect(value("--permission-mode")).toBe("dontAsk");
		expect(args).not.toContain("--settings");
		expect(value("--mcp-config")).toBe("/tmp/mcp.json");
		expect(args).toContain("--no-session-persistence");
		expect(value("--output-format")).toBe("json");
		expect(value("--model")).toBe("sonnet");
		expect(value("--allowedTools")).toBe("mcp__tunelo__chat_get_messages,mcp__tunelo__workfacts_gitlab_get_mr");
	});

	test("has a bound on its turns", () => {
		expect(args[args.indexOf("--max-turns") + 1]).toBe("10");
	});

	test("reaches a OneDash server without a token itself: only its hooks allow a tool there, of the fixed read list", () => {
		const direct = [{ name: "dash-prod", url: "https://dash.example.com/mcp" }];
		const withDirect = analysisArgs("opus", "/tmp/mcp.json", ["chat_get_messages"], 7, { settingsPath: "/tmp/hooks.json", agentsPath: "/tmp/agents.json" });
		const given = (flag: string) => withDirect[withDirect.indexOf(flag) + 1];
		expect(given("--tools")).toBe(TOOL_SEARCH);
		expect(given("--agents")).toBe("/tmp/agents.json");
		expect(analysisAgents(["chat_get_messages"], direct)).toHaveProperty([given("--agent") ?? "", "tools"], ["mcp__tunelo__chat_get_messages", ...directToolNames(direct), TOOL_SEARCH]);
		// However many servers are declared, their names stay out of the command line (Windows bounds it).
		expect(withDirect.join(" ")).not.toContain("dash-prod");
		expect(withDirect[withDirect.indexOf("--allowedTools") + 1]).toBe("mcp__tunelo__chat_get_messages");
		expect(withDirect[withDirect.indexOf("--settings") + 1]).toBe("/tmp/hooks.json");
		expect(directToolNames(direct)).toEqual(ONEDASH_READ_TOOLS.map((t) => `mcp__dash-prod__${t}`));
		expect(directToolNames(direct).every((t) => /^mcp__dash-prod__(admin_)?(list|get|find|search)_/.test(t))).toBe(true);
		expect(withDirect[withDirect.indexOf("--max-turns") + 1]).toBe("7");
		const tunelo = { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer ${TUNELO_MCP_HTTP_TICKET}" } };
		expect(analysisMcpConfig(tunelo, direct)).toEqual({ mcpServers: { tunelo: { ...tunelo, alwaysLoad: true }, "dash-prod": { type: "http", url: "https://dash.example.com/mcp" } } });
		// Without a direct server in the manifest, only tunelo's MCP.
		expect(analysisMcpConfig(tunelo)).toEqual({ mcpServers: { tunelo } });
		expect(args[args.indexOf("--allowedTools") + 1]).not.toContain("dash");
	});

	test("may be allowed only read tools", () => {
		const names = readOnlyExposedNames();
		expect(names).toContain("chat_get_messages");
		expect(names).toContain("workfacts_onedash_call");
		for (const write of ["chat_send_message", "chat_send_file", "kb_remember", "kb_save_note", "hanhtrinh_upsert_position", "chat_search_sessions"]) expect(names).not.toContain(write);
	});

	test("answers with its result text, or says why it did not", () => {
		expect(answerOf({ type: "result", subtype: "success", is_error: false, result: "{}", num_turns: 3 })).toEqual({ text: "{}", turns: 3 });
		expect(() => answerOf({ type: "result", subtype: "error_max_turns", is_error: true })).toThrow(new TurnFailed("claude-error"));
		expect(() => answerOf({ type: "result", subtype: "success", is_error: false, result: "", terminal_reason: "hook_stopped" })).toThrow(new TurnFailed("unfiltered-answer"));
		expect(() => answerOf(undefined)).toThrow(new TurnFailed("claude-empty"));
	});

	test.each([[400, "claude-error"], [413, "claude-error"], [401, "claude-refused"], [403, "claude-refused"], [429, "claude-refused"], [529, "claude-refused"]] as const)("tells what the API refused whatever was asked (%i: %s)", (status, code) => {
		expect(() => answerOf({ type: "result", subtype: "success", is_error: true, result: "x", api_error_status: status })).toThrow(new TurnFailed(code));
	});

	test("knows when claude would load every tool at once", () => {
		expect(loadsToolsOnDemand({})).toBe(true);
		expect(loadsToolsOnDemand({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "0", ENABLE_TOOL_SEARCH: "false" })).toBe(true);
		for (const name of ["CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) expect(loadsToolsOnDemand({ [name]: "1" })).toBe(false);
	});
});

describe.skipIf(process.platform === "win32")("a turn's run", () => {
	const TICKET = "ticket-of-the-test-0123456789";

	/** A stand-in for claude that writes down how it was started, then runs `body`. */
	function fakeClaude(body = "process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '{}', num_turns: 1 }));") {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "tunelo-turn-")));
		const bin = join(root, "claude");
		const seen = join(root, "seen.json");
		const script = [
			`#!${process.execPath}`,
			"const fs = require('node:fs');",
			"const args = process.argv.slice(2);",
			"const file = (flag) => (args.includes(flag) ? fs.readFileSync(args[args.indexOf(flag) + 1], 'utf8') : '');",
			`fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args, cwd: process.cwd(), inCwd: fs.readdirSync('.'), env: process.env, mcp: file('--mcp-config'), settings: file('--settings'), agents: file('--agents') }));`,
			body,
		];
		writeFileSync(bin, script.join("\n"));
		chmodSync(bin, 0o755);
		const scratchDir = join(root, "scratch");
		const turn = (over: Partial<AnalysisTurn> = {}): AnalysisTurn => ({
			bin, accountDir: join(root, "account"), model: "sonnet", prompt: "p", mcpUrl: "http://127.0.0.1:1/mcp", ticket: TICKET,
			tools: ["chat_get_me"], scratchDir, timeoutMs: 20_000, maxTurns: 10, ...over,
		});
		return { root, scratchDir, turn, seen: () => JSON.parse(readFileSync(seen, "utf8")) as { args: string[]; cwd: string; inCwd: string[]; env: Record<string, string>; mcp: string; settings: string; agents: string } };
	}

	test("has no memory and an empty private folder, keeps the account picked, and leaves no file", async () => {
		const c = fakeClaude();
		await runAnalysisTurn(c.turn());
		const seen = c.seen();
		expect(seen.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
		expect(seen.env.CLAUDE_CONFIG_DIR).toBe(join(c.root, "account"));
		expect(seen.cwd).toBe(join(c.scratchDir, "empty"));
		expect(seen.inCwd).toEqual([]);
		expect(seen.settings).toBe("");
		expect(process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBeUndefined();
		expect(readdirSync(c.scratchDir)).toEqual(["empty"]);
	});

	/** A stand-in's body for a turn with direct servers: each status it reports in turn (the last one again), and what it heard. */
	const gatedBody = (statuses: unknown[], heard: string) => `
		const statuses = ${JSON.stringify(statuses)};
		require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
			const m = JSON.parse(line);
			if (m.type === 'user') {
				fs.writeFileSync(${JSON.stringify(heard)}, m.message.content);
				return console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '{}', num_turns: 1 }));
			}
			const response = statuses.length > 1 ? statuses.shift() : statuses[0];
			if (response !== null) console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } }));
		}).on('close', () => process.exit(0));`;
	const DIRECT = [{ name: "dash-a", url: "https://a.example.com/mcp" }, { name: "dash-b", url: "https://b.example.com/mcp" }];
	const status = (a: string, b?: string) => ({ mcpServers: [{ name: "tunelo", status: "connected" }, { name: "dash-a", status: a }, ...(b ? [{ name: "dash-b", status: b }] : [])] });

	test("gives the prompt to claude only once every direct server is connected", async () => {
		const heard = join(mkdtempSync(join(tmpdir(), "tunelo-heard-")), "prompt");
		const c = fakeClaude(gatedBody([status("pending"), status("connected", "pending"), status("connected", "connected")], heard));
		expect(await runAnalysisTurn(c.turn({ direct: DIRECT, prompt: "câu hỏi" }))).toEqual({ text: "{}", turns: 1 });
		expect(readFileSync(heard, "utf8")).toBe("câu hỏi");
	});

	test.each([
		{ why: "one failed", statuses: [status("connected", "failed")], named: ["dash-b"] },
		{ why: "one needs sign-in", statuses: [status("needs-auth", "connected")], named: ["dash-a"] },
		{ why: "one is not there at all", statuses: [{ mcpServers: [{ name: "dash-b", status: "connected" }] }], named: ["dash-a"], waits: true },
		{ why: "one never connects", statuses: [status("connected", "pending")], named: ["dash-b"], waits: true },
		{ why: "the status cannot be read", statuses: [{ odd: true }], named: ["dash-a", "dash-b"] },
		{ why: "claude never says", statuses: [null], named: ["dash-a", "dash-b"], waits: true },
	])("ends without the prompt, naming the servers, when $why", async ({ statuses, named }) => {
		const heard = join(mkdtempSync(join(tmpdir(), "tunelo-heard-")), "prompt");
		const c = fakeClaude(gatedBody(statuses, heard));
		const run = runAnalysisTurn(c.turn({ direct: DIRECT, connectTimeoutMs: 300 }));
		await expect(run).rejects.toBeInstanceOf(ServersUnavailable);
		await expect(run).rejects.toMatchObject({ servers: named, code: "direct-unavailable" });
		expect(existsSync(heard)).toBe(false);
		expect(readdirSync(c.scratchDir)).toEqual(["empty"]);
	});

	test.each(["pending", "failed"])("ends without the prompt when tunelo's own server is %s, and leaves no direct server out", async (own) => {
		const heard = join(mkdtempSync(join(tmpdir(), "tunelo-heard-")), "prompt");
		const servers = ["dash-a", "dash-b"].map((name) => ({ name, status: "connected" }));
		const c = fakeClaude(gatedBody([{ mcpServers: [{ name: "tunelo", status: own }, ...servers] }], heard));
		const failure: unknown = await runAnalysisTurn(c.turn({ direct: DIRECT, connectTimeoutMs: 300 })).catch((err: unknown) => err);
		expect(failure).toMatchObject({ code: "mcp-off" });
		expect(failure).not.toBeInstanceOf(ServersUnavailable);
		expect(existsSync(heard)).toBe(false);
	});

	test.skipIf(process.platform === "win32").each([{ direct: DIRECT }, { direct: [] }])("ends in time though a process claude started holds its output open (%o)", async ({ direct }) => {
		const dir = mkdtempSync(join(tmpdir(), "tunelo-wrapper-"));
		const bin = join(dir, "claude");
		writeFileSync(bin, "#!/bin/sh\nsleep 8\n", { mode: 0o755 });
		const started = Date.now();
		await expect(runAnalysisTurn({ ...fakeClaude().turn({ direct }), bin, timeoutMs: 500 })).rejects.toBeInstanceOf(Error);
		expect(Date.now() - started).toBeLessThan(4_000);
	});

	test.each([{ direct: DIRECT }, { direct: [] }])("fails with its code when claude cannot start (%o)", async ({ direct }) => {
		const bin = join(mkdtempSync(join(tmpdir(), "tunelo-no-claude-")), "claude");
		await expect(runAnalysisTurn({ ...fakeClaude().turn({ direct }), bin })).rejects.toMatchObject({ code: "claude-start" });
	});

	test("does not start with direct servers where claude would load every tool at once", async () => {
		vi.stubEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "1");
		const c = fakeClaude();
		await expect(runAnalysisTurn(c.turn({ direct: DIRECT }))).rejects.toMatchObject({ servers: ["dash-a", "dash-b"] });
		expect(() => c.seen()).toThrow();
		vi.unstubAllEnvs();
	});

	test("gives the ticket only in the environment, and the hooks and the tools to a turn with direct servers", async () => {
		const heard = join(mkdtempSync(join(tmpdir(), "tunelo-heard-")), "prompt");
		const c = fakeClaude(gatedBody([{ mcpServers: [{ name: "tunelo", status: "connected" }, { name: "dash-prod", status: "connected" }] }], heard));
		await runAnalysisTurn(c.turn({ direct: [{ name: "dash-prod", url: "https://dash.example.com/mcp" }] }));
		const seen = c.seen();
		expect(JSON.stringify([seen.args, seen.mcp, seen.settings, seen.agents])).not.toContain(TICKET);
		expect(seen.env.TUNELO_MCP_HTTP_TICKET).toBe(TICKET);
		expect(seen.env).toMatchObject({ MAX_MCP_OUTPUT_TOKENS: "100000000", ENABLE_MCP_LARGE_OUTPUT_FILES: "false", ENABLE_TOOL_SEARCH: "true", MCP_DISCOVERY_CACHE: "false" });
		expect(seen.agents).toContain("mcp__dash-prod__list_hosts");
		const { hooks } = JSON.parse(seen.settings) as { hooks: Record<string, { hooks: Record<string, unknown>[] }[]> };
		expect(Object.keys(hooks)).toEqual(["PreToolUse", "PostToolUse", "PostToolBatch"]);
		for (const groups of Object.values(hooks)) {
			expect(groups[0]?.hooks[0]).toMatchObject({ type: "http", url: "http://127.0.0.1:1/read-only-hook", onFailure: "block", headers: { Authorization: "Bearer ${TUNELO_MCP_HTTP_TICKET}" } });
		}
		expect(readdirSync(c.scratchDir)).toEqual(["empty"]);
	});

	test("that fails says a fixed code, never what claude wrote", async () => {
		const said = fakeClaude("process.stderr.write('tin nhắn riêng của Lan'); process.exit(1);");
		await expect(runAnalysisTurn(said.turn())).rejects.toThrow(new TurnFailed("claude-exit"));
		const slow = fakeClaude("setInterval(() => undefined, 1000);");
		await expect(runAnalysisTurn(slow.turn({ timeoutMs: 600 }))).rejects.toThrow(new TurnFailed("claude-timeout"));
		await expect(runAnalysisTurn(slow.turn({ bin: "/nonexistent/claude" }))).rejects.toThrow(new TurnFailed("claude-start"));
		expect(readdirSync(slow.scratchDir)).toEqual(["empty"]);
	});
});

describe("the stored analysis", () => {
	afterEach(() => forgetSecrets());

	const base: AnalysisResult = {
		asker: { name: "Lan", role: "đồng nghiệp" },
		intent: { need: "Hỏi tiến độ", subtext: "" },
		context: { summary: "" },
		facts: [],
		missing_sources: ["OneDash"],
		drafts: [{ text: "Xong rồi", tone: "ngắn" }, { text: "Chiều nay xong", tone: "hẹn" }],
		open_items: [],
		profile_updates: [],
	};

	test("needs two or three drafts and real links", () => {
		expect(validate(analysisResultSchema, `\`\`\`json\n${JSON.stringify(base)}\n\`\`\``).ok).toBe(true);
		expect(validate(analysisResultSchema, JSON.stringify({ ...base, drafts: [base.drafts[0]] })).ok).toBe(false);
		const badLink = validate(analysisResultSchema, JSON.stringify({ ...base, facts: [{ text: "x", source: "gitlab", ref: "!1", url: "javascript:alert(1)" }] }));
		expect(badLink).toMatchObject({ ok: false });
	});

	test("keeps the shared contract: user ids as digits, intent and context as objects, due dates as ISO dates", () => {
		const checked = validate(
			analysisResultSchema,
			JSON.stringify({
				...base,
				asker: { user_id: 22, name: "Lan", role: "đồng nghiệp" },
				reply_to_seq: 3,
				open_items: [{ user_id: "22", text: "Gửi build", direction: "they_owe", due_at: "2026-12-01" }, { user_id: 22, text: "Không hạn", direction: "owner_owes", due_at: 0 }],
			}),
		);
		if (!checked.ok) throw new Error(checked.error);
		expect(checked.value.asker.user_id).toBe("22");
		expect(checked.value.open_items.map((i) => [i.user_id, i.due_at])).toEqual([["22", "2026-12-01"], ["22", undefined]]);
		expect(validate(analysisResultSchema, JSON.stringify({ ...base, intent: "Hỏi tiến độ" })).ok).toBe(false);
		expect(validate(analysisResultSchema, JSON.stringify({ ...base, open_items: [{ user_id: "22", text: "x", direction: "they_owe", due_at: "mai" }] })).ok).toBe(false);
	});

	test("answers the message the AI names when it is one of the run's, else the newest waiting one", () => {
		const run = { throughSeq: 9, pendingSeqs: [4, 7] } as const;
		const of = (picked: number | undefined) => replyToSeqOf({ ...run, runId: 1, fromSeq: 0, private: true, peerUserId: 2, profiles: [], openItems: [], voiceExamples: [], inboxLevel: "", opus: false, runsLeft: 1, opusRunsLeft: 1, pendingSeqs: [...run.pendingSeqs] }, picked);
		expect(of(5)).toBe(5);
		expect(of(12)).toBe(7);
		expect(of(undefined)).toBe(7);
	});

	test("follows the server's text rules: trimmed, not only spaces, no control characters, lengths in characters", () => {
		const ok = (over: object) => validate(analysisResultSchema, JSON.stringify({ ...base, ...over }));
		const trimmed = ok({
			intent: { need: "  Hỏi tiến độ\r\nhôm nay \n", subtext: " " },
			profile_updates: [{ user_id: 22, ai_summary: " dòng 1\n\tdòng 2 ", ai_topics: [" MR ", "  "] }],
		});
		if (!trimmed.ok) throw new Error(trimmed.error);
		expect(trimmed.value.intent).toEqual({ need: "Hỏi tiến độ\nhôm nay", subtext: "" });
		expect(trimmed.value.profile_updates).toEqual([{ user_id: 22, ai_summary: "dòng 1\n\tdòng 2", ai_topics: ["MR"] }]);
		const item = (text: string) => ({ open_items: [{ user_id: "22", text, direction: "they_owe" }] });
		const topics = (...list: string[]) => ({ profile_updates: [{ user_id: 22, ai_summary: "", ai_topics: list }] });
		for (const bad of [
			{ intent: { need: " \n ", subtext: "" } },
			item("   "),
			item("a\u0000b"),
			item("a\u0085b"),
			item("a\ud800b"),
			item("x".repeat(501)),
			{ facts: [{ text: "x", source: "gitlab", ref: "!1", url: "https://a\u0000b" }] },
			{ facts: [{ text: "x", source: "gitlab", ref: "!1", url: "https://a\ud800b" }] },
			{ open_items: [{ user_id: "22", text: "x", direction: "they_owe", due_at: "2026-12-01 (\u0000)" }] },
			topics("hai\ndòng"),
			topics("x".repeat(65)),
			topics(...Array.from({ length: 21 }, (_, i) => `t${i}`)),
		]) expect(ok(bad).ok, JSON.stringify(bad)).toBe(false);
		// Characters, not UTF-16 units: an emoji is one.
		expect(ok(item("😀".repeat(500))).ok).toBe(true);
	});

	test("takes a due date until 2100 only", () => {
		const due = (due_at: string) => validate(analysisResultSchema, JSON.stringify({ ...base, open_items: [{ user_id: "22", text: "x", direction: "they_owe", due_at }] })).ok;
		expect(Date.parse("2100-01-01T00:00:00Z") / 1000).toBe(MAX_DUE_AT);
		expect(due("2100-01-01T00:00:00Z")).toBe(true);
		expect(due("2100-01-01T00:00:01Z")).toBe(false);
		expect(due("9999-12-31")).toBe(false);
	});

	test("hides every secret in the parsed strings, escaped or not, and is checked again after", () => {
		const secret = 'pass"word\\with-escapes';
		rememberSecret(secret);
		const answer = { ...base, drafts: [{ text: `Khoá là ${secret}`, tone: "" }, { text: "Khác", tone: secret }], profile_updates: [{ user_id: 22, ai_summary: secret, ai_topics: [secret] }] };
		// Written as an AI may: every character of the secret escaped.
		const escaped = JSON.stringify(answer).replaceAll("pass", "\\u0070ass");
		const checked = validate(analysisResultSchema, escaped);
		if (!checked.ok) throw new Error(checked.error);
		expect(checked.value.drafts).toEqual([{ text: "Khoá là [hidden]", tone: "" }, { text: "Khác", tone: "[hidden]" }]);
		expect(checked.value.profile_updates).toEqual([{ user_id: 22, ai_summary: "[hidden]", ai_topics: ["[hidden]"] }]);

		// A text that only fits with the secret in it: refused once it is hidden, never cut.
		rememberSecret("abc");
		expect(validate(analysisResultSchema, JSON.stringify({ ...base, drafts: [{ text: "x", tone: "abc".repeat(20) }, { text: "y", tone: "" }] })).ok).toBe(false);
	});

	const begin: BeginAnalysis = {
		runId: 1, fromSeq: 0, throughSeq: 9, pendingSeqs: [], private: true, peerUserId: 2, openItems: [], voiceExamples: [], inboxLevel: "", opus: false, runsLeft: 1, opusRunsLeft: 1,
		profiles: Array.from({ length: 20 }, (_, i) => ({ userId: i + 1, displayName: "", addressForm: "", role: "" as const, department: "", projects: [], notes: "", aiSummary: "", aiTopics: [] })),
	};
	const size = (text: string) => Buffer.byteLength(text, "utf8");
	const run = { chatId: 1, model: "sonnet", durationMs: 1 };

	/** Every field of a result at its longest, made of `ch`. */
	function longest(ch: string): AnalysisResult {
		const of = (n: number) => ch.repeat(n);
		return {
			asker: { name: of(200), role: of(200), projects: Array.from({ length: 20 }, () => of(100)), summary: of(1000) },
			intent: { need: of(2000), subtext: of(2000) },
			context: { summary: of(3000), dm: of(2000), groups: of(2000) },
			facts: Array.from({ length: 12 }, () => ({ text: of(1000), source: "gitlab" as const, ref: of(300) })),
			missing_sources: Array.from({ length: 10 }, () => of(100)),
			drafts: Array.from({ length: 3 }, () => ({ text: of(4000), tone: of(60) })),
			open_items: Array.from({ length: 20 }, () => ({ user_id: "1", text: of(500), direction: "they_owe" as const })),
			profile_updates: begin.profiles.map((p) => ({ user_id: p.userId, ai_summary: of(2000), ai_topics: Array.from({ length: 20 }, () => of(64)) })),
		};
	}

	test.each(["ữ", "😀", '"', "\\", "\n", "x"])("fits the server's bounds whatever it holds (%j)", (ch) => {
		const put = putOf(begin, longest(ch), run);
		expect(size(asPostgres(JSON.parse(put.resultJson)))).toBeLessThanOrEqual(RESULT_JSON_MAX_BYTES);
		expect(size(JSON.stringify(putBody(put)))).toBeLessThanOrEqual(PUT_MAX_BYTES);
		expect((JSON.parse(put.resultJson) as AnalysisResult).drafts.length).toBeGreaterThanOrEqual(2);
	});

	/** A value as Postgres writes jsonb: its keys by length then bytes, a space after ":" and ",". */
	function asPostgres(value: unknown): string {
		if (Array.isArray(value)) return `[${value.map(asPostgres).join(", ")}]`;
		if (typeof value !== "object" || value === null) return JSON.stringify(value);
		const keys = Object.entries(value).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1));
		return `{${keys.map(([key, child]) => `${JSON.stringify(key)}: ${asPostgres(child)}`).join(", ")}}`;
	}

	test("is measured as Postgres writes it back, separators in strings aside", () => {
		// select '{"b":[1,2,[]],"a":{"x":"p,q:r"},"c":{}}'::jsonb::text
		const written = '{"a": {"x": "p,q:r"}, "b": [1, 2, []], "c": {}}';
		const value = { b: [1, 2, []], a: { x: "p,q:r" }, c: {} };
		expect(asPostgres(value)).toBe(written);
		for (const v of [value, longest("ữ"), longest('"'), longest("\n"), {}, [], [[], {}]]) expect(jsonbTextBytes(JSON.stringify(v))).toBe(size(asPostgres(v)));
	});

	test("fits when only the separators would put it over", () => {
		// Many short facts: the separators weigh the most.
		const many = (n: number, last: number) => ({ ...base, facts: [...Array.from({ length: n }, () => ({ text: "x", source: "kb" as const })), { text: "y".repeat(last), source: "kb" as const }] });
		const compact = size(JSON.stringify(many(1500, 1))) - size(JSON.stringify(many(0, 1)));
		const full = many(1500, RESULT_JSON_MAX_BYTES - compact - 600);
		const { profile_updates: _sent, ...stored } = full;
		expect(size(JSON.stringify(stored))).toBeLessThanOrEqual(RESULT_JSON_MAX_BYTES);
		expect(size(asPostgres(stored))).toBeGreaterThan(RESULT_JSON_MAX_BYTES);
		const put = putOf(begin, full, run);
		expect(size(asPostgres(JSON.parse(put.resultJson)))).toBeLessThanOrEqual(RESULT_JSON_MAX_BYTES);
	});

	test("names the servers it was made without, first and once, and drops them last", () => {
		const named = withMissing({ ...base, missing_sources: ["onedash DASH-A", "GitLab"] }, ["OneDash dash-a", "OneDash dash-b"]);
		expect(named.missing_sources).toEqual(["OneDash dash-a", "OneDash dash-b", "GitLab"]);
		expect(withMissing({ ...base, missing_sources: Array.from({ length: 10 }, (_, i) => `s${i}`) }, ["OneDash dash-a"]).missing_sources).toHaveLength(10);
		const put = putOf(begin, withMissing(longest("ữ"), ["OneDash dash-a"]), run);
		expect((JSON.parse(put.resultJson) as AnalysisResult).missing_sources[0]).toBe("OneDash dash-a");
	});

	test("drops profile updates first when only the whole request is too big", () => {
		const big = { ...longest("x"), facts: base.facts, open_items: [], profile_updates: longest("ữ").profile_updates };
		const put = putOf(begin, big, run);
		expect(put.profileUpdates.length).toBeGreaterThan(0);
		expect(put.profileUpdates.length).toBeLessThan(20);
		const { profile_updates: _sent, ...stored } = big;
		expect(JSON.parse(put.resultJson)).toEqual(stored);
	});

	test("drops facts from the end when the stored result is too big", () => {
		const put = putOf(begin, { ...longest("ữ"), open_items: [], context: { summary: "" }, drafts: base.drafts, intent: base.intent, facts: Array.from({ length: 40 }, () => ({ text: "ữ".repeat(1000), source: "gitlab" as const })) }, run);
		const { facts } = JSON.parse(put.resultJson) as AnalysisResult;
		expect(facts.length).toBeGreaterThan(0);
		expect(facts.length).toBeLessThan(40);
	});
});
