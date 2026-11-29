// "Cần trả lời": the folder right after Chưa đọc that lists the chats the
// user's machine levelled as needing an answer (now or later), counts the
// ones that need it now, and labels their rows; reading a chat drops the
// label.
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { ChatType, InboxLevel } from "@achoo254/chat-proto/chats";
import { inFolder } from "../src/messaging/data/format.ts";
import { ChatFixture } from "./support/fake-chat.ts";
import { renderMessaging } from "./support/render-messaging.tsx";

const LONG = { timeout: 8000 };

afterEach(cleanup);

describe("the reply folder filter", () => {
	it("holds the chats that wait for an answer now or later, whatever their kind", () => {
		expect(inFolder("group", "reply", true, "now")).toBe(true);
		expect(inFolder("private", "reply", true, "later")).toBe(true);
		expect(inFolder("private", "reply", true, "info")).toBe(false);
		expect(inFolder("private", "reply", true, "none")).toBe(false);
		expect(inFolder("private", "reply", true)).toBe(false);
	});
});

describe("the reply folder", () => {
	it("comes after Chưa đọc, counts the chats that need an answer now and labels the rows", async () => {
		const fixture = new ChatFixture();
		const lan = fixture.addUser("Lan");
		const minh = fixture.addUser("Minh");
		const tom = fixture.addUser("Tôm");
		const urgent = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, lan], { externalApp: "telegram" });
		const later = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, minh], { externalApp: "zalo" });
		const notice = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, tom], { externalApp: "telegram" });
		fixture.send(lan, urgent, "tin gấp");
		fixture.send(minh, later, "tin để sau");
		fixture.send(tom, notice, "tin thông báo");
		fixture.setInboxLevel(urgent, InboxLevel.NOW);
		fixture.setInboxLevel(later, InboxLevel.LATER);
		fixture.setInboxLevel(notice, InboxLevel.INFO);
		renderMessaging(fixture, "/");

		const rail = await screen.findByRole("navigation", { name: "Thư mục chat" }, LONG);
		const reply = await within(rail).findByRole("button", { name: /^Cần trả lời/ }, LONG);
		const labels = within(rail)
			.getAllByRole("button")
			.map((button) => button.textContent ?? "");
		expect(labels.findIndex((text) => text.startsWith("Cần trả lời"))).toBe(labels.findIndex((text) => text.startsWith("Chưa đọc")) + 1);
		// Only the chat that needs an answer now is counted.
		expect(await within(reply).findByLabelText("1 chat cần trả lời ngay", {}, LONG)).toBeTruthy();

		const urgentRow = (await screen.findByText("tin gấp", {}, LONG)).closest("a") as HTMLElement;
		expect(within(urgentRow).getByText("Cần trả lời")).toBeTruthy();
		const laterRow = screen.getByText("tin để sau").closest("a") as HTMLElement;
		expect(within(laterRow).getByText("Để sau")).toBeTruthy();
		const noticeRow = screen.getByText("tin thông báo").closest("a") as HTMLElement;
		expect(within(noticeRow).getByText("Thông báo")).toBeTruthy();

		await userEvent.click(reply);
		expect(await screen.findByText("tin gấp", {}, LONG)).toBeTruthy();
		expect(screen.getByText("tin để sau")).toBeTruthy();
		expect(screen.queryByText("tin thông báo")).toBeNull();
	});

	it("drops the label once the level goes away", async () => {
		const fixture = new ChatFixture();
		const lan = fixture.addUser("Lan");
		const chat = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, lan], { externalApp: "telegram" });
		fixture.send(lan, chat, "anh ơi gấp");
		fixture.setInboxLevel(chat, InboxLevel.NOW);
		renderMessaging(fixture, "/");
		const row = (await screen.findByText("anh ơi gấp", {}, LONG)).closest("a") as HTMLElement;
		expect(await within(row).findByText("Cần trả lời", {}, LONG)).toBeTruthy();

		// Read on another device: the server puts the level back, and the update reaches this session.
		fixture.setInboxLevel(chat, InboxLevel.UNSPECIFIED);
		await waitFor(() => expect(within(screen.getByText("anh ơi gấp").closest("a") as HTMLElement).queryByText("Cần trả lời")).toBeNull(), LONG);
	});
});
