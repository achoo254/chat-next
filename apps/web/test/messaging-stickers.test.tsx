// Stickers through the real client core and the in-memory server: the button
// next to "Đính kèm" opens a panel with one tab per pack, a tap sends the
// sticker, and the message is drawn bare, without a bubble.
import { ChatType } from "@achoo254/chat-proto/chats";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ChatFixture } from "./support/fake-chat.ts";
import { renderMessaging } from "./support/render-messaging.tsx";

const LONG = { timeout: 8000 };

function setup() {
	const f = new ChatFixture();
	const lan = f.addUser("Lan Anh", { username: "lananh" });
	const chat = f.createChat(ChatType.GROUP, "Nhóm nhãn dán", [f.selfId, lan]);
	f.enableMedia();
	f.send(lan, chat, "Chào cả nhà");
	return { f, chat };
}

async function open(f: ChatFixture, chat: number) {
	renderMessaging(f, `/c/${chat}`);
	const log = await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
	await within(log).findByText("Chào cả nhà", {}, LONG);
	return log;
}

describe("stickers", () => {
	it("sends a sticker of the chosen pack and draws it without a bubble", async () => {
		const { f, chat } = setup();
		f.addStickerPack("tieude_by_TieuDeStickerBot", "Tiểu Đệ", true, ["👋", "🙏"]);
		f.addStickerPack("MyCats", "Mèo", false, ["😺"]);
		const log = await open(f, chat);

		await userEvent.click(screen.getByRole("button", { name: "Nhãn dán" }));
		const panel = await screen.findByRole("dialog", { name: "Nhãn dán" }, LONG);
		const tabs = await within(panel).findAllByRole("tab", {}, LONG);
		expect(tabs.map((t) => t.textContent)).toEqual(["Tiểu Đệ", "Mèo"]);
		expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");

		await userEvent.click(within(panel).getByRole("tab", { name: "Mèo" }));
		await userEvent.click(await within(panel).findByRole("button", { name: "😺" }, LONG));
		await waitFor(() => expect(f.stickersSent).toEqual([{ chatId: chat, topicId: 0, setName: "MyCats", position: 1 }]), LONG);
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Nhãn dán" })).toBeNull(), LONG);
		await waitFor(() => expect(log.querySelector(".sticker-pic")).not.toBeNull(), LONG);
	});

	it("says so when there is no pack, and closes with Escape", async () => {
		const { f, chat } = setup();
		await open(f, chat);
		const button = screen.getByRole("button", { name: "Nhãn dán" });
		await userEvent.click(button);
		const panel = await screen.findByRole("dialog", { name: "Nhãn dán" }, LONG);
		await within(panel).findByText("Chưa có nhãn dán nào", {}, LONG);
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Nhãn dán" })).toBeNull(), LONG);
		expect(document.activeElement).toBe(button);
	});
});
