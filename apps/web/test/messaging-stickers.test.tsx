// Stickers through the real client core and the in-memory server: the button
// of emoji opens one panel for both; its sticker tab has one tab per pack, a tap sends the
// sticker (answering the message being replied to), and the message is drawn
// bare, without a bubble.
import { ChatType } from "@achoo254/chat-proto/chats";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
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

async function openPanel() {
	await userEvent.click(screen.getByRole("button", { name: "Emoji và nhãn dán" }));
	const panel = await screen.findByRole("dialog", { name: "Emoji và nhãn dán" }, LONG);
	await userEvent.click(within(panel).getByRole("tab", { name: "Nhãn dán" }));
	return panel;
}

describe("stickers", () => {
	it("sends a sticker of the chosen pack and draws it without a bubble", async () => {
		const { f, chat } = setup();
		f.addStickerPack("tieude_by_TieuDeStickerBot", "Tiểu Đệ", true, ["👋", "🙏"]);
		f.addStickerPack("MyCats", "Mèo", false, ["😺"]);
		const log = await open(f, chat);

		const panel = await openPanel();
		const packs = await within(panel).findByRole("tablist", { name: "Bộ nhãn dán" }, LONG);
		const tabs = within(packs).getAllByRole("tab");
		expect(tabs.map((t) => t.getAttribute("aria-label"))).toEqual(["Tiểu Đệ", "Mèo"]);
		expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
		// The pictures come through the media flow with the pack as their context.
		await waitFor(() => expect(panel.querySelectorAll(".sticker-grid img")).toHaveLength(2), LONG);

		await userEvent.click(within(panel).getByRole("tab", { name: "Mèo" }));
		await userEvent.click(await within(panel).findByRole("button", { name: "😺" }, LONG));
		await waitFor(() => expect(f.stickersSent.map((s) => [s.setName, s.position, s.documentId, s.replyToSeq])).toEqual([["MyCats", 1, "9001", 0]]), LONG);
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Emoji và nhãn dán" })).toBeNull(), LONG);
		await waitFor(() => expect(log.querySelector(".sticker-pic")).not.toBeNull(), LONG);
	});

	it("answers the message being replied to and ends the reply", async () => {
		const { f, chat } = setup();
		f.addStickerPack("tieude_by_TieuDeStickerBot", "Tiểu Đệ", true, ["👋"]);
		const log = await open(f, chat);
		const target = within(log).getByText("Chào cả nhà").closest<HTMLElement>(".msg");
		if (target === null) throw new Error("message not found");
		const seq = Number(target.dataset.seq);
		fireEvent.contextMenu(target);
		const menu = await screen.findByRole("menu", { name: "Thao tác với tin" });
		await userEvent.click(within(menu).getByRole("menuitem", { name: "Trả lời" }));
		expect(await screen.findByText("Trả lời Lan Anh")).toBeTruthy();

		const panel = await openPanel();
		await userEvent.click(await within(panel).findByRole("button", { name: "👋" }, LONG));
		await waitFor(() => expect(f.stickersSent.map((s) => s.replyToSeq)).toEqual([seq]), LONG);
		await waitFor(() => expect(screen.queryByText("Trả lời Lan Anh")).toBeNull(), LONG);
	});

	it("sends again with the same random id after a failed send", async () => {
		const { f, chat } = setup();
		f.addStickerPack("tieude_by_TieuDeStickerBot", "Tiểu Đệ", true, ["👋"]);
		f.stickerSendFailures = 1;
		await open(f, chat);
		const panel = await openPanel();
		const sticker = await within(panel).findByRole("button", { name: "👋" }, LONG);
		await userEvent.click(sticker);
		await screen.findByText("Không gửi được nhãn dán. Thử lại.", {}, LONG);
		await waitFor(() => expect(sticker).toHaveProperty("disabled", false), LONG);
		await userEvent.click(sticker);
		await waitFor(() => expect(f.stickersSent).toHaveLength(2), LONG);
		expect(f.stickersSent[1]?.randomId).toBe(f.stickersSent[0]?.randomId);
	});

	it("plays a video sticker in the panel", async () => {
		const { f, chat } = setup();
		f.addStickerPack("MyClips", "Clip", false, ["🎉"], true);
		await open(f, chat);
		const panel = await openPanel();
		const sticker = await within(panel).findByRole("button", { name: "🎉" }, LONG);
		await waitFor(() => expect(sticker.querySelector("video")).not.toBeNull(), LONG);
		const video = sticker.querySelector("video");
		expect(video?.muted).toBe(true);
		expect(video?.loop).toBe(true);
	});

	it("says so when there is no pack, and closes with Escape", async () => {
		const { f, chat } = setup();
		await open(f, chat);
		const button = screen.getByRole("button", { name: "Emoji và nhãn dán" });
		const panel = await openPanel();
		await within(panel).findByText("Chưa có nhãn dán nào", {}, LONG);
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Emoji và nhãn dán" })).toBeNull(), LONG);
		expect(document.activeElement).toBe(button);
	});

	it("switches between emoji and stickers, opens on the tab used last, and its button closes it", async () => {
		const { f, chat } = setup();
		await open(f, chat);
		const panel = await openPanel();
		await userEvent.click(within(panel).getByRole("tab", { name: "Emoji" }));
		const emoji = within(panel).getByRole("group", { name: "Chèn emoji" });
		expect(emoji.contains(document.activeElement)).toBe(true);
		await userEvent.click(within(panel).getByRole("tab", { name: "Nhãn dán" }));
		await within(panel).findByText("Chưa có nhãn dán nào", {}, LONG);
		const button = screen.getByRole("button", { name: "Emoji và nhãn dán" });
		await userEvent.click(button);
		expect(screen.queryByRole("dialog", { name: "Emoji và nhãn dán" })).toBeNull();
		await userEvent.click(button);
		const again = await screen.findByRole("dialog", { name: "Emoji và nhãn dán" }, LONG);
		expect(within(again).getByRole("tab", { name: "Nhãn dán" }).getAttribute("aria-selected")).toBe("true");
	});
});
