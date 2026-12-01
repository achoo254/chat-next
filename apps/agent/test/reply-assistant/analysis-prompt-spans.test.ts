// What the prompt says of the messages it holds, and of those it does not.
import { expect, test } from "vitest";
import { replyToSeqOf } from "../../src/reply-assistant/analysis-result.ts";
import { analysisPrompt } from "../../src/reply-assistant/analysis-prompt.ts";
import { beginOf } from "../../src/reply-assistant/reply-machine-api.ts";

const message = (seq: number, skip = false) => ({ seq, topicId: 0, fromId: 5, from: "Lan", date: 0, text: `tin ${seq}`, media: "", skip });
const prompt = (begin: object, seqs: number[], skipped: number[] = []) =>
	analysisPrompt({
		begin: beginOf({ fromSeq: "90", throughSeq: "100", ...begin }), chatId: 7, chatTitle: "", self: { id: 1, name: "Tôi" },
		messages: [...seqs.map((s) => message(s)), ...skipped.map((s) => message(s, true))].sort((a, b) => a.seq - b.seq), tools: [], pastedContext: "",
	}).split("\n");

test.each([{ spans: [] }, { spans: [{ fromSeq: "98", toSeq: "100", messages: 3 }] }])("one span, with nothing left unread: as it always was", (begin) => {
	const lines = prompt(begin, [98, 99, 100]);
	expect(lines).toContain("Tin nhắn (3 tin gần nhất, cũ trước mới sau):");
	expect(lines).toContain("Đã phân tích tới seq 90; lần này tới seq 100.");
	expect(lines.join()).not.toMatch(/Không có ở đây|Chưa lần nào đọc hết|đọc bù|CÓ THỂ ĐÃ TRẢ LỜI/);
});

test("says once, between two spans, what is not there, also when the messages around it were recalled", () => {
	const spans = [{ fromSeq: "10", toSeq: "20", messages: 11 }, { fromSeq: "98", toSeq: "100", messages: 3 }];
	for (const skipped of [[], [20, 98]]) {
		const lines = prompt({ spans, caughtUpSeqs: ["19"], wasUnreadAfterSeq: "9", wasUnreadBeforeSeq: "21" }, [18, 19, 20, 98, 99, 100].filter((s) => !skipped.includes(s)), skipped);
		const at = lines.findIndex((l) => l.startsWith("(Không có ở đây"));
		expect(lines[at]).toBe("(Không có ở đây: các tin giữa seq 20 và 98, lần phân tích trước đã đọc; không ghi vào missing_sources.)");
		expect(lines.filter((l) => l.startsWith("(Không có ở đây"))).toHaveLength(1);
		expect(lines[at - 1]).toContain(skipped.length > 0 ? "[seq 19 · CŨ, CÓ THỂ ĐÃ TRẢ LỜI]" : "[seq 20]");
		expect(lines[at + 1]).toContain(skipped.length > 0 ? "[seq 99]" : "[seq 98]");
		expect(lines).toContain("Tin nhắn (6 tin: một đoạn đọc bù, rồi các tin gần nhất, cũ trước mới sau):");
	}
});

test("says what is left unread, above the messages", () => {
	const lines = prompt({ unreadAfterSeq: "10", unreadBeforeSeq: "98", spans: [{ fromSeq: "98", toSeq: "100", messages: 3 }] }, [98, 99, 100]);
	const at = lines.findIndex((l) => l.startsWith("Chưa lần nào đọc hết các tin giữa seq 10 và 98"));
	expect(at).toBeGreaterThan(0);
	expect(at).toBeLessThan(lines.findIndex((l) => l.startsWith("Tin nhắn (3 tin gần nhất")));
});

// What is read on right before the newest messages makes one span with them: the prompt still says it is new.
test("says what it reads on was not read before, apart from what waits now", () => {
	const unread = { wasUnreadAfterSeq: "95", wasUnreadBeforeSeq: "98" };
	const read = { ...unread, fromSeq: "100", throughSeq: "101", spans: [{ fromSeq: "94", toSeq: "101", messages: 8 }] };
	const seqs = [94, 95, 96, 97, 98, 99, 100, 101];
	const lines = prompt({ ...read, pendingSeqs: ["101"], caughtUpSeqs: ["97"] }, seqs);
	expect(lines).toContain("Đã phân tích tới seq 100, trừ các tin giữa seq 95 và 98 chưa được đọc hết; lần này tới seq 101.");
	expect(lines.find((l) => l.startsWith("Lần này đọc bù các tin từ seq 96 đến 97, "))).toContain("nháp và reply_to_seq theo tin CHỜ TRẢ LỜI mới nhất");
	expect(lines.filter((l) => l.startsWith("[seq ") && l.includes("·")).map((l) => l.slice(0, l.indexOf("]") + 1))).toEqual(["[seq 97 · CŨ, CÓ THỂ ĐÃ TRẢ LỜI]", "[seq 101 · CHỜ TRẢ LỜI]"]);
});

test("a run with no room to read on says only what is still unread", () => {
	const lines = prompt({ wasUnreadAfterSeq: "10", wasUnreadBeforeSeq: "20", unreadAfterSeq: "10", unreadBeforeSeq: "98", spans: [{ fromSeq: "98", toSeq: "100", messages: 3 }] }, [98, 99, 100]);
	expect(lines.join()).not.toContain("đọc bù");
	expect(lines.some((l) => l.startsWith("Chưa lần nào đọc hết các tin giữa seq 10 và 98"))).toBe(true);
});

test("a run with nothing new answers no message it only reads on", () => {
	expect(replyToSeqOf(beginOf({ fromSeq: "100", throughSeq: "100", caughtUpSeqs: ["60"] }), undefined)).toBeUndefined();
});
