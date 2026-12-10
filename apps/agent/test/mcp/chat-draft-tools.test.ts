import { describe, expect, test } from "vitest";
import { DRAFT_MAX, registerChatDraftTools } from "../../src/mcp/chat-draft-tools.ts";
import { ToolTable } from "../../src/mcp/groups.ts";

describe("chat_draft_reply", () => {
	const table = new ToolTable();
	registerChatDraftTools(table);

	test("takes a draft and sends nothing", async () => {
		const result = await table.call("draft_reply", { text: "Dạ, em gửi anh bản quy trình nhé." });
		expect(result.isError).not.toBe(true);
		expect(JSON.stringify(result.content)).toContain("nothing was sent");
	});

	test("refuses an empty draft and one longer than a Telegram message", async () => {
		expect((await table.call("draft_reply", { text: "   " })).isError).toBe(true);
		expect((await table.call("draft_reply", { text: "x".repeat(DRAFT_MAX + 1) })).isError).toBe(true);
		expect((await table.call("draft_reply", {})).isError).toBe(true);
	});
});
