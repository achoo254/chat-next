// Links, e-mails, @mentions and #hashtags in message text: detected on
// messages stored without entities (the same rules as the server), shown
// as controls, and what tapping each one does.
import { ChatType } from "@achoo254/chat-proto/chats";
import { EntityType } from "@achoo254/chat-proto/messages";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { entity } from "./support/demo-data.ts";
import { ChatFixture } from "./support/fake-chat.ts";
import { renderMessaging } from "./support/render-messaging.tsx";

const LONG = { timeout: 8000 };
const TEXT = "🎬 Hỏi @minh_nv hoặc @khong_ai_ca về #ĐàLạt, xem hoandat.com/abc hay gửi an@hoandat.vn";

afterEach(() => {
	window.localStorage.clear();
	vi.restoreAllMocks();
});

function toastText(): string {
	return document.querySelector(".toast")?.textContent ?? "";
}

/** A group where Minh posted TEXT as plain text (no entities), opened; `more` posts more first. */
async function openChat(more: (fixture: ChatFixture, from: number, chat: number) => void = () => undefined) {
	const fixture = new ChatFixture();
	const minh = fixture.addUser("Minh Nguyễn", { username: "minh_nv" });
	const chat = fixture.createChat(ChatType.GROUP, "Nhóm du lịch", [fixture.selfId, minh]);
	more(fixture, minh, chat);
	fixture.send(minh, chat, TEXT);
	renderMessaging(fixture, `/c/${chat}`);
	const log = await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
	await within(log).findByRole("button", { name: "@minh_nv" }, LONG);
	return { log };
}

describe("detected entities", () => {
	it("shows the link, mention, hashtag and e-mail of a plain message", async () => {
		const { log } = await openChat();
		const link = within(log).getByRole("link", { name: "hoandat.com/abc" });
		expect(link.getAttribute("href")).toBe("https://hoandat.com/abc");
		expect(within(log).getByRole("button", { name: "@minh_nv" }).className).toContain("mention");
		expect(within(log).getByRole("button", { name: "#ĐàLạt" }).className).toContain("hashtag");
		expect(within(log).getByRole("button", { name: "an@hoandat.vn" }).getAttribute("aria-haspopup")).toBe("menu");
		// The text around them is unchanged.
		expect(log.querySelector(".bubble p")?.textContent).toContain(TEXT);
	});

	it("opens the card of a mentioned user, and says when a username is unknown", async () => {
		const { log } = await openChat();
		await userEvent.click(within(log).getByRole("button", { name: "@minh_nv" }));
		const card = await screen.findByRole("menu", { name: "Thẻ của Minh Nguyễn" }, LONG);
		// No private chat with Minh yet: the card does not start one.
		const message = within(card).getByRole("menuitem", { name: /Nhắn tin riêng/ });
		expect(message.getAttribute("aria-disabled")).toBe("true");
		expect(message.textContent).toContain("Chưa có cuộc trò chuyện riêng");
		await userEvent.click(message);
		expect(screen.getByRole("menu", { name: "Thẻ của Minh Nguyễn" })).toBeTruthy();
		await userEvent.click(within(card).getByRole("menuitem", { name: "Xem trang cá nhân" }));
		expect(await screen.findByRole("dialog", { name: "Thông tin · Minh Nguyễn" }, LONG)).toBeTruthy();
		expect(screen.queryByRole("menu")).toBeNull();
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), LONG);

		await userEvent.click(within(log).getByRole("button", { name: "@khong_ai_ca" }));
		await waitFor(() => expect(toastText()).toContain("Không tìm thấy @khong_ai_ca"), LONG);
		expect(screen.queryByRole("menu")).toBeNull();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("opens the private chat you have with a person tagged by name, as a synced Zalo or Telegram tag shows", async () => {
		const tagged = "Chị Ngân xem giúp, cảm ơn Bạn nhé";
		let ngan = 0;
		let privateChat = 0;
		const { log } = await openChat((fixture, from, chat) => {
			ngan = fixture.addUser("Ngân");
			privateChat = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, ngan]);
			fixture.send(ngan, privateChat, "Chào anh");
			fixture.send(from, chat, tagged, {
				entities: [
					entity(EntityType.MENTION_NAME, tagged, "Ngân", { userId: BigInt(ngan) }),
					entity(EntityType.MENTION_NAME, tagged, "Bạn", { userId: BigInt(fixture.selfId) }),
				],
			});
		});
		// Your own name is highlighted but is no control.
		await waitFor(() => expect(log.querySelector("span.mention.me")?.textContent).toBe("Bạn"), LONG);
		const tag = within(log).getByRole("button", { name: "Ngân" });
		expect(tag.getAttribute("aria-haspopup")).toBe("menu");
		await userEvent.click(tag);
		const card = await screen.findByRole("menu", { name: "Thẻ của Ngân" }, LONG);
		expect(document.activeElement).toBe(within(card).getByRole("menuitem", { name: "Nhắn tin riêng" }));
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("menu")).toBeNull();
		expect(document.activeElement).toBe(tag);

		await userEvent.click(tag);
		await userEvent.click(within(await screen.findByRole("menu", { name: "Thẻ của Ngân" })).getByRole("menuitem", { name: "Nhắn tin riêng" }));
		await waitFor(() => expect(window.location.pathname).toBe(`/c/${privateChat}`), LONG);
	});

	it("leaves an @word of a Zalo chat, such as its tag of everyone, as no control: Zalo has no usernames", async () => {
		const fixture = new ChatFixture();
		const minh = fixture.addUser("Minh Nguyễn", { username: "minh_nv" });
		const chat = fixture.createChat(ChatType.GROUP, "Nhóm Zalo", [fixture.selfId, minh], { externalApp: "zalo" });
		fixture.send(minh, chat, "@All họp lúc 9 giờ nhé");
		renderMessaging(fixture, `/c/${chat}`);
		const log = await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
		await waitFor(() => expect(log.querySelector("span.mention")?.textContent).toBe("@All"), LONG);
		expect(within(log).queryByRole("button", { name: "@All" })).toBeNull();
	});

	it("looks an @username of a Telegram chat up in Telegram when tapped, never as a Chat user, and never you", async () => {
		const fixture = new ChatFixture();
		const minh = fixture.addUser("Minh Nguyễn", { username: "minh_nv" });
		const tgMinh = fixture.addUser("Minh (Telegram)");
		const chat = fixture.createChat(ChatType.GROUP, "Nhóm Telegram", [fixture.selfId, minh], { externalApp: "telegram" });
		fixture.bridge.mentionUsers.set("minh_nv", tgMinh);
		const tagged = "@minh_nv @ductrung và Bạn";
		fixture.send(minh, chat, tagged, {
			entities: [entity(EntityType.MENTION_NAME, tagged, "Bạn", { userId: BigInt(fixture.selfId) })],
		});
		renderMessaging(fixture, `/c/${chat}`);
		const log = await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
		// A mention by id (the bridge resolves Telegram's own) still points at you, and only it.
		await waitFor(() => expect(log.querySelector("span.mention.me")?.textContent).toBe("Bạn"), LONG);
		expect(log.querySelectorAll(".mention.me")).toHaveLength(1);
		// The @username is Telegram's: the card is the person Telegram knows by it, not the Chat user of that username.
		await userEvent.click(await within(log).findByRole("button", { name: "@minh_nv" }, LONG));
		expect(await screen.findByRole("menu", { name: "Thẻ của Minh (Telegram)" }, LONG)).toBeTruthy();
		expect(fixture.bridge.calls).toContain(`mention:${chat}:minh_nv`);
		await userEvent.keyboard("{Escape}");
		await userEvent.click(within(log).getByRole("button", { name: "@ductrung" }));
		await waitFor(() => expect(toastText()).toContain("Không tìm thấy @ductrung"), LONG);
		expect(screen.queryByRole("menu")).toBeNull();
	});

	it("searches the chat for a tapped hashtag", async () => {
		const { log } = await openChat();
		await userEvent.click(within(log).getByRole("button", { name: "#ĐàLạt" }));
		const box = await screen.findByRole("searchbox", { name: "Tìm trong Nhóm du lịch" }, LONG);
		expect((box as HTMLInputElement).value).toBe("#ĐàLạt");
	});

	it("offers to copy an e-mail address or write to it, instead of opening mail at once", async () => {
		const written: string[] = [];
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (text: string) => Promise.resolve(void written.push(text)) } });
		const opened = vi.spyOn(window, "open").mockReturnValue(null);
		const { log } = await openChat();
		const address = within(log).getByRole("button", { name: "an@hoandat.vn" });

		await userEvent.click(address);
		expect(await screen.findByRole("menu", { name: "Email an@hoandat.vn" })).toBeTruthy();
		expect(address.getAttribute("aria-expanded")).toBe("true");
		expect(opened).not.toHaveBeenCalled();
		// Pressing the address again closes the menu instead of reopening it.
		await userEvent.click(address);
		expect(screen.queryByRole("menu")).toBeNull();
		await userEvent.click(address);
		let menu = await screen.findByRole("menu", { name: "Email an@hoandat.vn" });
		// Focus starts on the first item; Esc closes the menu and returns to the address.
		expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Sao chép" }));
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("menu")).toBeNull();
		expect(document.activeElement).toBe(address);

		await userEvent.click(address);
		menu = await screen.findByRole("menu", { name: "Email an@hoandat.vn" });
		await userEvent.click(within(menu).getByRole("menuitem", { name: "Sao chép" }));
		await waitFor(() => expect(toastText()).toContain("Đã sao chép email"), LONG);
		expect(written).toEqual(["an@hoandat.vn"]);
		expect(screen.queryByRole("menu")).toBeNull();

		// "Gửi mail" is a plain mailto: link, as mail links are everywhere in the app.
		await userEvent.click(address);
		menu = await screen.findByRole("menu", { name: "Email an@hoandat.vn" });
		const send = within(menu).getByRole("menuitem", { name: "Gửi mail" });
		expect(send.getAttribute("href")).toBe("mailto:an@hoandat.vn");
		const stayHere = (event: Event) => event.preventDefault();
		document.addEventListener("click", stayHere, { capture: true, once: true });
		await userEvent.click(send);
		expect(screen.queryByRole("menu")).toBeNull();
		expect(opened).not.toHaveBeenCalled();
	});

	it("never nests a control in a link, and keeps a hidden spoiler's links out of reach", async () => {
		const linked = "Hỏi @minh_nv nhé";
		const hidden = "Bí mật #ĐàLạt";
		const { log } = await openChat((fixture, from, chat) => {
			// A sender may nest a mention in a link; it shows as a mention but is no button inside the link.
			fixture.send(from, chat, linked, {
				entities: [entity(EntityType.TEXT_LINK, linked, linked, { url: "https://hoandat.com/x" }), entity(EntityType.MENTION, linked, "@minh_nv")],
			});
			fixture.send(from, chat, hidden, { entities: [entity(EntityType.SPOILER, hidden, hidden)] });
		});
		const link = await within(log).findByRole("link", { name: linked }, LONG);
		expect(link.querySelector("button")).toBeNull();
		expect(link.querySelector(".mention")?.textContent).toBe("@minh_nv");
		const spoiler = within(log).getByRole("button", { name: "Nội dung ẩn, bấm để hiện" });
		expect(spoiler.querySelector("[inert]")?.textContent).toBe(hidden);
		await userEvent.click(spoiler);
		// Revealed, its hashtag works like any other.
		await waitFor(() => expect(log.querySelector(".spoiler.revealed button.hashtag")?.textContent).toBe("#ĐàLạt"));
	});
});
