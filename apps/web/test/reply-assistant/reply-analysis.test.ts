// Reading a reply analysis's result, the edit ratio of a sent draft and
// finding the message a sent draft became.
import { describe, expect, it } from "vitest";
import { editRatio, parseAnalysis, safeUrl } from "../../src/messaging/data/reply-analysis.ts";
import { sentSeqIn } from "../../src/messaging/data/reply-outcome.ts";
import { askerId, prefillOf } from "../../src/messaging/ui/reply-analysis-parts.tsx";

const FULL = JSON.stringify({
	asker: { user_id: 42, name: "Anh Nam", role: "boss", projects: ["OneDash"], summary: "Trưởng nhóm" },
	intent: { need: "Hỏi tiến độ MR", subtext: "Cần trước 5 giờ chiều" },
	context: { dm: "Hôm qua đã hứa gửi", groups: ["Nhóm Dev nhắc deadline"] },
	facts: [{ text: "MR !42 đã duyệt", source: { title: "MR !42", url: "https://git.example/mr/42" } }, { text: "Không có link", source: "OneDash" }, { text: "Link xấu", url: "javascript:alert(1)" }],
	drafts: ["Dạ em gửi chiều nay ạ", { text: "Dạ MR đã duyệt rồi anh", reply_to_seq: 77 }, { text: "" }, "nháp 4", "nháp 5"],
	reply_to_seq: 70,
});

describe("parseAnalysis", () => {
	it("reads every part of a full result", () => {
		const result = parseAnalysis(FULL);
		expect(result?.asker).toEqual({ userId: 42, name: "Anh Nam", role: "boss", projects: ["OneDash"], summary: "Trưởng nhóm" });
		expect(result?.intent).toBe("Hỏi tiến độ MR");
		expect(result?.subtext).toBe("Cần trước 5 giờ chiều");
		expect(result?.context).toEqual(["Hôm qua đã hứa gửi", "Nhóm Dev nhắc deadline"]);
		expect(result?.facts).toEqual([
			{ text: "MR !42 đã duyệt", source: "MR !42", url: "https://git.example/mr/42" },
			{ text: "Không có link", source: "OneDash", url: "" },
			{ text: "Link xấu", source: "", url: "" },
		]);
	});

	it("keeps at most three drafts, each replying to its own message or the analysed one", () => {
		expect(parseAnalysis(FULL)?.drafts).toEqual([
			{ text: "Dạ em gửi chiều nay ạ", replyToSeq: 70 },
			{ text: "Dạ MR đã duyệt rồi anh", replyToSeq: 77 },
			{ text: "nháp 4", replyToSeq: 70 },
		]);
	});

	it("leaves a part empty when its key is missing or of another shape, and refuses what is no object", () => {
		const result = parseAnalysis(JSON.stringify({ intent: 5, context: "Một dòng", drafts: "không phải danh sách" }));
		expect(result?.intent).toBe("");
		expect(result?.context).toEqual(["Một dòng"]);
		expect(result?.drafts).toEqual([]);
		expect(result?.asker.role).toBe("");
		expect(parseAnalysis("[1,2]")).toBeNull();
		expect(parseAnalysis("not json")).toBeNull();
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
	];
	it("finds the user's own newest message with that text sent since then", () => {
		expect(sentSeqIn(messages, 1, "Dạ em gửi ạ", 150)).toBe(12);
		expect(sentSeqIn(messages, 1, "khác", 0)).toBe(0);
		expect(sentSeqIn(messages, 1, "Dạ em gửi ạ", 300)).toBe(0);
	});
});

describe("who asks", () => {
	const result = parseAnalysis(FULL);
	it("is the sender of the newest waiting message, else the person the analysis names, else the private chat's other person", () => {
		expect(askerId(9, result, 5)).toBe(9);
		expect(askerId(0, result, 5)).toBe(42);
		expect(askerId(0, null, 5)).toBe(5);
	});

	it("fills «Thêm vào danh bạ» from the analysis", () => {
		expect(prefillOf("Nam Telegram", result)).toEqual({ displayName: "Anh Nam", role: "boss", projects: ["OneDash"] });
		expect(prefillOf("Nam Telegram", null)).toEqual({ displayName: "Nam Telegram", role: "", projects: [] });
	});
});
