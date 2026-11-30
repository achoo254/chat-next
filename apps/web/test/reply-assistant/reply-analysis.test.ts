// Reading a reply analysis's result, the edit ratio of a sent draft and
// finding the message a sent draft became.
import type { ReplyAnalysisJson } from "@achoo254/chat-remote-protocol";
import { describe, expect, it } from "vitest";
import { editRatio, parseAnalysis, safeUrl } from "../../src/messaging/data/reply-analysis.ts";
import { sentSeqIn } from "../../src/messaging/data/reply-outcome.ts";
import { prefillOf, replyPeopleIds } from "../../src/messaging/ui/reply-analysis-parts.tsx";

const CONTRACT: ReplyAnalysisJson = {
	asker: { user_id: "42", name: "Anh Nam", role: "boss", projects: ["OneDash"], summary: "Trưởng nhóm" },
	intent: { need: "Hỏi tiến độ MR", subtext: "Cần trước 5 giờ chiều" },
	context: { summary: "Đang chờ review", dm: "Hôm qua đã hứa gửi", groups: "Nhóm Dev nhắc deadline" },
	facts: [
		{ text: "MR !42 đã duyệt", source: "gitlab", ref: "MR !42", url: "https://git.example/mr/42" },
		{ text: "Không có link", source: "onedash", ref: "đơn 7" },
		{ text: "Link xấu", source: "other", url: "javascript:alert(1)" },
	],
	missing_sources: ["KPI", "OneDash prod"],
	drafts: [
		{ text: "Dạ em gửi chiều nay ạ", tone: "ngắn gọn" },
		{ text: "Dạ MR đã duyệt rồi anh", tone: "chi tiết" },
		{ text: "nháp 3", tone: "hoãn lại" },
	],
	reply_to_seq: 70,
	open_items: [{ user_id: "42", text: "Gửi bản build", direction: "owner_owes", due_at: "2026-12-01" }],
};
const FULL = JSON.stringify(CONTRACT);

describe("parseAnalysis", () => {
	it("reads every part of the shared contract", () => {
		const result = parseAnalysis(FULL);
		expect(result?.asker).toEqual({ userId: 42, name: "Anh Nam", role: "boss", projects: ["OneDash"], summary: "Trưởng nhóm" });
		expect(result?.intent).toBe("Hỏi tiến độ MR");
		expect(result?.subtext).toBe("Cần trước 5 giờ chiều");
		expect(result?.context).toEqual(["Đang chờ review", "Hôm qua đã hứa gửi", "Nhóm Dev nhắc deadline"]);
		expect(result?.facts).toEqual([
			{ text: "MR !42 đã duyệt", source: "gitlab", ref: "MR !42", url: "https://git.example/mr/42" },
			{ text: "Không có link", source: "onedash", ref: "đơn 7", url: "" },
			{ text: "Link xấu", source: "other", ref: "", url: "" },
		]);
		expect(result?.missingSources).toEqual(["KPI", "OneDash prod"]);
	});

	it("keeps at most three drafts with their tone, each replying to the message the analysis answers", () => {
		const drafts = [...CONTRACT.drafts, { text: "", tone: "x" }, { text: "nháp 5", tone: "" }];
		expect(parseAnalysis(JSON.stringify({ ...CONTRACT, drafts }))?.drafts).toEqual([
			{ text: "Dạ em gửi chiều nay ạ", tone: "ngắn gọn", replyToSeq: 70 },
			{ text: "Dạ MR đã duyệt rồi anh", tone: "chi tiết", replyToSeq: 70 },
			{ text: "nháp 3", tone: "hoãn lại", replyToSeq: 70 },
		]);
		const { reply_to_seq: _none, ...withoutReply } = CONTRACT;
		expect(parseAnalysis(JSON.stringify(withoutReply))?.drafts[0]?.replyToSeq).toBe(0);
	});

	it("leaves a part empty when its key is missing or of another type, and refuses what is no object", () => {
		const result = parseAnalysis(JSON.stringify({ asker: { user_id: 42, role: 7 }, intent: "Hỏi", context: ["Một dòng"], facts: [5, { text: 3 }], missing_sources: "KPI", drafts: "không phải danh sách", reply_to_seq: "70", repo_prompt: "x", pasted_context: 5 }));
		expect(result).toEqual({
			asker: { userId: 0, name: "", role: "", projects: [], summary: "" },
			intent: "",
			subtext: "",
			context: [],
			facts: [],
			missingSources: [],
			drafts: [],
			repoPrompt: null,
			pastedContext: "",
		});
		expect(parseAnalysis("[1,2]")).toBeNull();
		expect(parseAnalysis("not json")).toBeNull();
	});

	it("reads the repository prompt and what was pasted back, and drops a prompt with nothing to copy", () => {
		const repo_prompt = { project: "billing", why: "Cần biết MR đã lên prod chưa", prompt: "  MR !12 đã lên prod chưa?\nTrả lời ngắn.  " };
		const result = parseAnalysis(JSON.stringify({ ...CONTRACT, repo_prompt, pasted_context: " Đã lên lúc 15:00 " }));
		expect(result?.repoPrompt).toEqual({ project: "billing", why: "Cần biết MR đã lên prod chưa", prompt: "MR !12 đã lên prod chưa?\nTrả lời ngắn." });
		expect(result?.pastedContext).toBe("Đã lên lúc 15:00");
		expect(parseAnalysis(FULL)?.repoPrompt).toBeNull();
		expect(parseAnalysis(JSON.stringify({ ...CONTRACT, repo_prompt: { project: "billing", why: "x", prompt: " " } }))?.repoPrompt).toBeNull();
		expect(parseAnalysis(JSON.stringify({ ...CONTRACT, repo_prompt: { why: 3, prompt: "p" } }))?.repoPrompt).toEqual({ project: "", why: "", prompt: "p" });
	});

	it("only links pages", () => {
		expect(safeUrl("https://a.example/x")).toBe("https://a.example/x");
		expect(safeUrl("data:text/html,hi")).toBe("");
		expect(safeUrl("nope")).toBe("");
	});
});

describe("editRatio", () => {
	it("is 0 for the draft as is, the share of characters changed otherwise, at most 1", () => {
		expect(editRatio("Dạ em gửi ạ", "  Dạ em gửi ạ ")).toBe(0);
		expect(editRatio("abcd", "abcx")).toBe(0.25);
		expect(editRatio("ab", "một câu khác hẳn")).toBe(1);
		expect(editRatio("", "")).toBe(0);
	});
});

describe("sentSeqIn", () => {
	const messages = [
		{ seq: 10, fromId: 1, text: "Dạ em gửi ạ", date: 100 },
		{ seq: 11, fromId: 2, text: "Dạ em gửi ạ", date: 200 },
		{ seq: 12, fromId: 1, text: "Dạ em gửi ạ", date: 200 },
		{ seq: 13, fromId: 1, text: "Dạ em gửi ạ", date: 200 },
	];
	const text = "Dạ em gửi ạ";
	it("finds the user's own message with that text sent since then", () => {
		expect(sentSeqIn(messages, 1, { text, afterSeq: 0, since: 150 })).toBe(12);
		expect(sentSeqIn(messages, 1, { text: "khác", afterSeq: 0, since: 0 })).toBe(0);
		expect(sentSeqIn(messages, 1, { text, afterSeq: 0, since: 300 })).toBe(0);
	});

	it("takes the first one after the chat's newest message when it was sent, never an older one with the same text", () => {
		expect(sentSeqIn(messages, 1, { text, afterSeq: 10, since: 0 })).toBe(12);
		expect(sentSeqIn(messages, 1, { text, afterSeq: 12, since: 0 })).toBe(13);
		expect(sentSeqIn(messages, 1, { text, afterSeq: 13, since: 0 })).toBe(0);
	});
});

describe("who asks", () => {
	const result = parseAnalysis(FULL);
	it("is who waits while something does, never whoever an earlier analysis named; a private chat has one other person", () => {
		const ids = (pending: boolean, sender: number, privatePeer: number, of = result) => replyPeopleIds({ pending, sender, result: of, privatePeer });
		expect(ids(true, 9, 0)).toEqual({ asker: 9, analysed: 42 });
		expect(ids(true, 0, 0)).toEqual({ asker: 0, analysed: 42 });
		expect(ids(false, 0, 0)).toEqual({ asker: 42, analysed: 42 });
		expect(ids(true, 9, 0, null)).toEqual({ asker: 9, analysed: 0 });
		expect(ids(false, 0, 0, null)).toEqual({ asker: 0, analysed: 0 });
		// The AI may say the question is another person's: a private chat does not make it the other side's.
		expect(ids(true, 0, 5)).toEqual({ asker: 5, analysed: 42 });
		expect(ids(false, 0, 5)).toEqual({ asker: 5, analysed: 42 });
		const unnamed = result === null ? null : { ...result, asker: { ...result.asker, userId: 0 } };
		expect(ids(false, 0, 5, unnamed)).toEqual({ asker: 5, analysed: 5 });
		expect(ids(false, 0, 0, unnamed)).toEqual({ asker: 0, analysed: 0 });
		expect(ids(false, 0, 5, null)).toEqual({ asker: 5, analysed: 0 });
	});

	it("fills «Thêm vào danh bạ» from the analysis", () => {
		expect(prefillOf("Nam Telegram", result)).toEqual({ displayName: "Anh Nam", role: "boss", projects: ["OneDash"] });
		expect(prefillOf("Nam Telegram", null)).toEqual({ displayName: "Nam Telegram", role: "", projects: [] });
	});
});
