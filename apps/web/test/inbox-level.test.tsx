// The level the user's machine gave a chat (Dialog.inboxLevel) labels its row:
// Cần trả lời, Để sau or Thông báo; reading the chat drops the label.
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChatType, InboxLevel } from "@achoo254/chat-proto/chats";
import { ChatFixture } from "./support/fake-chat.ts";
import { renderMessaging } from "./support/render-messaging.tsx";

const LONG = { timeout: 8000 };

afterEach(cleanup);

describe("the inbox level label", () => {
	it("labels the rows by the level the machine gave", async () => {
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

		const urgentRow = (await screen.findByText("tin gấp", {}, LONG)).closest("a") as HTMLElement;
		expect(within(urgentRow).getByText("Cần trả lời")).toBeTruthy();
		const laterRow = screen.getByText("tin để sau").closest("a") as HTMLElement;
		expect(within(laterRow).getByText("Để sau")).toBeTruthy();
		const noticeRow = screen.getByText("tin thông báo").closest("a") as HTMLElement;
		expect(within(noticeRow).getByText("Thông báo")).toBeTruthy();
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
