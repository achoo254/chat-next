// The read-only turn's claude: no built-in tool, no setting source, only
// tunelo's MCP with the named read tools; its JSON result read back; and the
// stored analysis kept within its 64 KiB.
import { describe, expect, test } from "vitest";
import { analysisArgs, analysisMcpConfig, answerOf } from "../../src/providers/claude/analysis-runner.ts";
import { ONEDASH_READ_TOOLS } from "../../src/mcp/work-facts/onedash-read-proxy.ts";
import { RESULT_JSON_MAX_BYTES, replyToSeqOf, resultJson } from "../../src/reply-assistant/analysis-result.ts";
import { type AnalysisResult, analysisResultSchema, validate } from "../../src/reply-assistant/analysis-schema.ts";
import { readOnlyExposedNames } from "../../src/mcp/read-only-scope.ts";

describe("the turn's claude", () => {
	const args = analysisArgs("sonnet", "/tmp/mcp.json", ["chat_get_messages", "workfacts_gitlab_get_mr"]);

	test("has no built-in tool, no setting source and only tunelo's MCP", () => {
		const value = (flag: string) => args[args.indexOf(flag) + 1];
		expect(value("--tools")).toBe("");
		expect(value("--setting-sources")).toBe("");
		expect(args).toContain("--strict-mcp-config");
		expect(value("--mcp-config")).toBe("/tmp/mcp.json");
		expect(args).toContain("--no-session-persistence");
		expect(value("--output-format")).toBe("json");
		expect(value("--model")).toBe("sonnet");
		expect(value("--allowedTools")).toBe("mcp__tunelo__chat_get_messages,mcp__tunelo__workfacts_gitlab_get_mr");
	});

	test("has a bound on its turns", () => {
		expect(args[args.indexOf("--max-turns") + 1]).toBe("10");
	});

	test("reaches a OneDash server without a token itself, allowed only the fixed read list there", () => {
		const direct = [{ name: "dash-prod", url: "https://dash.example.com/mcp" }];
		const withDirect = analysisArgs("opus", "/tmp/mcp.json", ["chat_get_messages"], direct, 7);
		const allowed = (withDirect[withDirect.indexOf("--allowedTools") + 1] ?? "").split(",");
		expect(allowed).toEqual(["mcp__tunelo__chat_get_messages", ...ONEDASH_READ_TOOLS.map((t) => `mcp__dash-prod__${t}`)]);
		expect(allowed.filter((t) => t.startsWith("mcp__dash-prod__")).every((t) => /^mcp__dash-prod__(admin_)?(list|get|find|search)_/.test(t))).toBe(true);
		expect(withDirect[withDirect.indexOf("--max-turns") + 1]).toBe("7");
		const tunelo = { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer ${TUNELO_MCP_HTTP_TICKET}" } };
		expect(analysisMcpConfig(tunelo, direct)).toEqual({ mcpServers: { tunelo, "dash-prod": { type: "http", url: "https://dash.example.com/mcp" } } });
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
		expect(answerOf(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "{}", num_turns: 3 }))).toEqual({ text: "{}", turns: 3 });
		expect(() => answerOf(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true }))).toThrow("error_max_turns");
		expect(() => answerOf("plain text")).toThrow("JSON result");
	});
});

describe("the stored analysis", () => {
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

	test("drops facts from the end until it fits in 64 KiB", () => {
		const fact = { text: "ữ".repeat(1000), source: "gitlab" as const, ref: "!1" };
		const big: AnalysisResult = { ...base, context: { summary: "ữ".repeat(3000) }, drafts: Array.from({ length: 3 }, () => ({ text: "ữ".repeat(4000), tone: "" })), facts: Array.from({ length: 12 }, () => fact) };
		const json = resultJson(big);
		expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(RESULT_JSON_MAX_BYTES);
		const facts = (JSON.parse(json) as { facts: unknown[] }).facts;
		expect(facts.length).toBeGreaterThan(0);
		expect(facts.length).toBeLessThan(12);
	});
});
