import { describe, expect, test } from "vitest";
import { DRAFT_MAX, PROFILE_SUMMARY_MAX, registerChatDraftTools } from "../../src/mcp/chat-draft-tools.ts";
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

describe("chat_draft_contact_profile", () => {
	const table = new ToolTable();
	registerChatDraftTools(table);
	const call = (args: Record<string, unknown>) => table.call("draft_contact_profile", args);

	test("takes a proposal and saves nothing", async () => {
		const result = await call({ summary: "Sếp trực tiếp, đang duyệt OKR.", topics: ["OKR tháng 12"] });
		expect(result.isError).not.toBe(true);
		expect(JSON.stringify(result.content)).toContain("nothing was saved");
	});

	test("refuses what a profile cannot hold", async () => {
		expect((await call({ summary: " ", topics: [] })).isError).toBe(true);
		expect((await call({ summary: "x".repeat(PROFILE_SUMMARY_MAX + 1), topics: [] })).isError).toBe(true);
		expect((await call({ summary: "x", topics: ["y".repeat(65)] })).isError).toBe(true);
		// The profile's form splits topics at commas.
		expect((await call({ summary: "x", topics: ["OKR, KPI"] })).isError).toBe(true);
		expect((await call({ summary: "x", topics: Array.from({ length: 21 }, (_, i) => `t${i}`) })).isError).toBe(true);
	});
});
