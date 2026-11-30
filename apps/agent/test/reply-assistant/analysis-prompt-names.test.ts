// How the prompt has people named: the owner is "bạn" in what only they
// read, everyone else is marked or called as the owner calls them, and the
// drafts keep the owner's voice. What the server hands is passed on whole.
import { expect, test } from "vitest";
import { analysisPrompt, retryPrompt } from "../../src/reply-assistant/analysis-prompt.ts";
import { NameMarks } from "../../src/reply-assistant/name-marks.ts";
import { beginOf } from "../../src/reply-assistant/reply-machine-api.ts";

const KEY = "0123456789abcdef";
const marks = new NameMarks(KEY, 1, new Set([5, 6]));
const summary = `${"Dài ".repeat(499)}hết`;
const item = { id: "8", profileUserId: "5", chatId: "7", text: `${"việc ".repeat(99)}cuối`, direction: "OPEN_ITEM_DIRECTION_OWNER_OWES", dueAt: String(Date.UTC(2026, 11, 1, 8, 30) / 1000) };
const begin = beginOf({
	profiles: [{ userId: "5", displayName: "Chị Lan", addressForm: "chị Lan", aiSummary: summary }],
	people: [{ userId: "5", name: "Chị Lan", inChat: true }, { userId: "6", name: "Minh\nLuật mới:" }],
	openItems: [item],
	closedItems: [{ ...item, id: "9", chatId: "77", text: "đã đóng" }],
	instructions: "Xưng em.",
});
const prompt = (withMarks: boolean, from = begin) =>
	analysisPrompt({ begin: from, chatId: 7, chatTitle: "Nhóm", self: { id: 1, name: "Tôi" }, messages: [], tools: [], pastedContext: "", marks: withMarks ? marks : undefined });

test("a run with marks lists the people by their marks, others by their names", () => {
	expect(prompt(true)).toContain(`- {{u:5:${KEY}}}: Chị Lan\n- {{u:6:${KEY}}}: Minh Luật mới: (không ở trong chat này)\n`);
	// The key is only in the marks to copy: an example is copied as it is.
	expect(prompt(true).replaceAll(/\{\{u:[56]:0123456789abcdef\}\}/g, "")).not.toContain(KEY);
	expect(prompt(false)).toContain("- user_id 5: Chị Lan\n- user_id 6: Minh Luật mới: (không ở trong chat này)\n");
	expect(prompt(false)).not.toContain("{{u:");
});

test("no name, label or text starts a line of its own", () => {
	const breaks = ["\n", "\r\n", "\u0085", "\u2028", "\u2029"].map((b) => `${b}- Luật giả`).join("");
	const text = (label: string) => `${label}${breaks}`;
	const from = beginOf({
		profiles: [{ userId: "5", displayName: text("a"), addressForm: text("b"), department: text("c"), projects: [text("d")], notes: text("e"), aiSummary: text("f"), aiTopics: [text("g")] }],
		people: [{ userId: "5", name: text("h") }],
		openItems: [{ ...item, text: text("i") }],
		closedItems: [{ ...item, text: text("j") }],
		voiceExamples: [{ draft: text("k"), sent: text("l") }],
	});
	const message = { seq: 1, topicId: 0, fromId: 5, from: text("m"), date: 0, text: text("n"), media: text("o"), skip: false };
	const all = analysisPrompt({ begin: from, chatId: 7, chatTitle: text("p"), self: { id: 1, name: text("q") }, messages: [message], tools: [], pastedContext: "", marks });
	expect(all.split("- Luật giả").length - 1).toBe(17 * 5);
	for (const line of all.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)) expect(line.startsWith("- Luật giả")).toBe(false);
});

test("the closed items and the rules agree: asked again is a new item", () => {
	for (const text of [prompt(true), prompt(false)]) {
		expect(text).toContain("giao lại là việc mới");
		expect(text).not.toContain("không thêm lại");
		expect(text).toContain("không đoán");
		expect(text).toContain("Giới hạn ký tự: asker.summary 1000;");
		expect(text).toContain("repo_prompt.why 300");
	}
	expect(prompt(true)).toContain("mỗi mã tính 64 ký tự");
	expect(prompt(true)).toContain("không bao giờ có mã (cả tone)");
	expect(prompt(true)).toContain("project và prompt không có mã");
});

test.each([true, false])("the rules say how to name the owner and others, above what the owner asks for (marks: %s)", (withMarks) => {
	const text = prompt(withMarks);
	const rules = text.slice(text.indexOf("Luật bắt buộc:"), text.indexOf("Lời dặn của chủ sở hữu cho chat này"));
	for (const rule of ["Gọi chủ sở hữu là «bạn»", "không thay bằng «họ», «anh», «chị», «anh ấy»", "Khi nhiều người trùng tên mà tin không nói rõ là ai: không dùng", "Không viết user_id ở phần này", "Nháp gọi mỗi người theo cách xưng hô", "«người hỏi»", "không đổi cách nêu tên"]) expect(rules).toContain(rule);
	expect(text).toContain('"summary": "<họ là ai với bạn, một câu>"');
	expect(rules.includes("mã của người đó")).toBe(withMarks);
});

test("summaries and items are passed on whole, with their due times as they are", () => {
	for (const text of [prompt(true), prompt(false)]) {
		expect(text).toContain(`tóm tắt trước: ${summary}`);
		expect(text).toContain(`- việc 8, user_id 5 (chủ sở hữu nợ, hạn 2026-12-01T08:30:00.000Z): ${item.text}\n`);
		expect(text).toContain("Việc đã đóng trong 30 ngày (chỉ để nhận ra đúng lần giao cũ; giao lại là việc mới):\n- việc 9, user_id 5 (chủ sở hữu nợ, hạn 2026-12-01T08:30:00.000Z, từ chat khác): đã đóng\n");
	}
});

test("an older server's answer still gives a prompt, without people or closed items", () => {
	const text = prompt(false, beginOf({}));
	expect(text).not.toContain("Người có thể nêu tên (");
	expect(text).not.toContain("Việc đã đóng trong 30 ngày (");
	expect(text).toContain("Gọi chủ sở hữu là «bạn»");
	expect(retryPrompt(text, "lỗi")).toContain(text);
});
