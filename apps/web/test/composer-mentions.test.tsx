// Mentions in a group's message box: "@" opens the members whose name matches, a pick puts
// "@Name " in the text, and the sent message carries a mention of that member (which a synced
// chat takes to the other app as a real tag).
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { mentionEntities } from "../src/messaging/ui/mention-entities.ts";
import { seedDemo } from "./support/demo-data.ts";
import { boxValue } from "./support/plain-text-box.ts";
import { renderMessaging } from "./support/render-messaging.tsx";

const LONG = { timeout: 5000 };

describe("the mentions of a draft", () => {
	it("point every '@Name' of a picked member still in the text at them, and nothing else", () => {
		const picked = [
			{ name: "Lan Anh", userId: 2 },
			{ name: "Lan", userId: 3 },
		];
		expect(mentionEntities("@Lan Anh và @Lan ơi, @Lanh không", picked)).toEqual([
			{ type: "mention_name", offset: 0, length: 8, userId: 2 },
			{ type: "mention_name", offset: 12, length: 4, userId: 3 },
		]);
		// Edited away, or glued to a word: plain text.
		expect(mentionEntities("chào @Lan Ann, mail@Lan Anh", picked)).toEqual([{ type: "mention_name", offset: 5, length: 4, userId: 3 }]);
		// UTF-16 offsets, as the server counts them.
		expect(mentionEntities("😀 @Minh", [{ name: "Minh", userId: 4 }])).toEqual([{ type: "mention_name", offset: 3, length: 5, userId: 4 }]);
		expect(mentionEntities("không ai", picked)).toEqual([]);
	});

	it("make the first '@all' standing alone a mention of everyone, once '@all' was picked", () => {
		const picked = [{ name: "Lan", userId: 3 }];
		expect(mentionEntities("@all họp, @Lan nhé", picked, true)).toEqual([
			{ type: "mention_all", offset: 0, length: 4 },
			{ type: "mention_name", offset: 10, length: 4, userId: 3 },
		]);
		expect(mentionEntities("mail@all @allx @all", [], true)).toEqual([{ type: "mention_all", offset: 15, length: 4 }]);
		expect(mentionEntities("@all @all", [], true)).toEqual([{ type: "mention_all", offset: 0, length: 4 }]);
		// Not picked: plain text.
		expect(mentionEntities("@all họp", [])).toEqual([]);
	});
});

describe("the '@' list of a group's message box", () => {
	it("lists the matching members, puts the pick in the text and sends it as a mention", async () => {
		const demo = seedDemo();
		renderMessaging(demo.fixture, `/c/${demo.ids.ops}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);

		await userEvent.type(box, "chào @la");
		const list = await screen.findByRole("listbox", { name: "Thành viên để nhắc tên" }, LONG);
		await waitFor(() => expect(within(list).getAllByRole("option").map((o) => o.querySelector(".inline-text")?.textContent)).toEqual(["Lan Anh@lananh"]), LONG);

		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(boxValue(box)).toBe("chào @Lan Anh "), LONG);
		expect(screen.queryByRole("listbox", { name: "Thành viên để nhắc tên" })).toBeNull();

		await userEvent.type(box, "xem giúp{Enter}");
		const log = screen.getByRole("log");
		const sent = await within(log).findByText("@Lan Anh", { selector: ".mention" }, LONG);
		expect(sent.closest(".bubble")?.textContent).toContain("chào @Lan Anh xem giúp");
	});

	it("offers '@all' first and sends it as a mention of everyone", async () => {
		const demo = seedDemo();
		renderMessaging(demo.fixture, `/c/${demo.ids.ops}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);

		await userEvent.type(box, "@a");
		const list = await screen.findByRole("listbox", { name: "Thành viên để nhắc tên" }, LONG);
		await waitFor(() => expect(within(list).getAllByRole("option")[0]?.getAttribute("data-id")).toBe("composer-mentions-all"), LONG);

		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(boxValue(box)).toBe("@all "), LONG);
		await userEvent.type(box, "họp nhé{Enter}");
		const log = screen.getByRole("log");
		const sent = await within(log).findByText("@all", { selector: ".mention" }, LONG);
		expect(sent.closest(".bubble")?.textContent).toContain("@all họp nhé");
	});

	it("sends an '@all' typed without the list as a mention of everyone too", async () => {
		const demo = seedDemo();
		renderMessaging(demo.fixture, `/c/${demo.ids.ops}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);

		await userEvent.type(box, "họp nhé @all");
		await userEvent.keyboard("{Escape}");
		await userEvent.type(box, " {Enter}");
		await waitFor(() => expect(demo.fixture.sent.at(-1)).toMatchObject({ text: "họp nhé @all", all: true }), LONG);
	});

	it("says when an '@all' comes within five minutes of the last one there and so mentions nobody", async () => {
		const demo = seedDemo();
		renderMessaging(demo.fixture, `/c/${demo.ids.ops}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
		for (const text of ["@all một", "@all hai"]) {
			await userEvent.type(box, text);
			await userEvent.keyboard("{Escape}{Enter}");
			await waitFor(() => expect(demo.fixture.sent.at(-1)?.text).toBe(text), LONG);
		}
		await waitFor(() => expect(document.querySelector(".toast")?.textContent).toContain("trong 5 phút qua"), LONG);
	});

	it("does not list the user, and says when no member matches", async () => {
		const demo = seedDemo();
		renderMessaging(demo.fixture, `/c/${demo.ids.ops}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);

		await userEvent.type(box, "@");
		const list = await screen.findByRole("listbox", { name: "Thành viên để nhắc tên" }, LONG);
		await waitFor(() => expect(within(list).getAllByRole("option").length).toBeGreaterThan(0), LONG);
		const self = demo.fixture.selfId;
		expect(within(list).queryAllByRole("option").some((o) => o.getAttribute("data-id") === `composer-mentions-${self}`)).toBe(false);

		await userEvent.type(box, "zzz");
		expect(await screen.findByText("Không có thành viên nào khớp", {}, LONG)).toBeTruthy();
	});

	it("is not there in a chat with one person", async () => {
		const demo = seedDemo();
		renderMessaging(demo.fixture, `/c/${demo.ids.lanAnh}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
		await userEvent.type(box, "@la");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(screen.queryByRole("listbox", { name: "Thành viên để nhắc tên" })).toBeNull();
	});
});
