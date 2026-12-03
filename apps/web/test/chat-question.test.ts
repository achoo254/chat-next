// The question the AI panel sends: Knowledge documents go as ids and versions
// only (never a title or text), before the quoted messages and the question,
// and the transcript folds them away again.
import { describe, expect, it } from "vitest";
import { splitAsked, wrapChatContext, wrapKbDocuments, wrapQuotedMessages } from "../src/machines/chat-question.ts";

const DOCS = [
	{ id: "0f1e2d3c-4b5a-4968-8776-655443322110", version: 3, title: "Cấu hình mạng riêng tư" },
	{ id: "11111111-2222-4333-8444-555555555555", version: 1, title: "Ghi chú" },
];

describe("kb documents in a question", () => {
	it("sends ids and versions, never titles", () => {
		const block = wrapKbDocuments(DOCS);
		expect(block).toContain("kb_get_document");
		expect(block).toContain("- id: 0f1e2d3c-4b5a-4968-8776-655443322110, version: 3");
		expect(block).toContain("- id: 11111111-2222-4333-8444-555555555555, version: 1");
		expect(block).not.toContain("Cấu hình mạng riêng tư");
		expect(block).not.toContain("Ghi chú");
	});

	it("folds back out of the transcript with the context, the quote and the question", () => {
		const text = `${wrapChatContext("Hội thoại: Lan")}\n\n${wrapKbDocuments(DOCS)}\n\n${wrapQuotedMessages("tin #3")}\n\nnghĩa là gì?`;
		const parts = splitAsked(text);
		expect(parts).toEqual({ context: "Hội thoại: Lan", docs: expect.stringContaining("- id: 0f1e2d3c"), quote: "tin #3", question: "nghĩa là gì?" });
	});

	it("reads a question that is only documents and one without any", () => {
		expect(splitAsked(`${wrapKbDocuments(DOCS)}\n\ntóm tắt giúp`)).toEqual({ context: "", docs: expect.any(String), quote: "", question: "tóm tắt giúp" });
		// No documents: no `docs` at all, as before.
		expect(splitAsked(wrapQuotedMessages("chỉ tin"))).toEqual({ context: "", quote: "chỉ tin", question: "" });
		expect(splitAsked("câu hỏi thường")).toBeNull();
	});
});
