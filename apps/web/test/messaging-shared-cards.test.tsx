// Shared places and contact cards (imported from Telegram by the bridge) through the
// real client core and the in-memory server: a venue shows its name, address and a
// map link, a bare point shows "Vị trí" with its coordinates, a contact shows its
// name and a tel: link, and the chat list names each with 📍 / 👤.
import { ChatType } from "@achoo254/chat-proto/chats";
import { screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { coordinates, mapUrl } from "../src/messaging/ui/shared-card-view.tsx";
import { ChatFixture } from "./support/fake-chat.ts";
import { renderMessaging } from "./support/render-messaging.tsx";

const LONG = { timeout: 8000 };

// An open chat starts loading the bridge delivery chunk; these tests are short
// enough to end while it still loads, so it is in before they start.
beforeAll(async () => {
	await import("../src/messaging/ui/bridge-message-state.tsx");
});
const venue = { latitude: 21.0285, longitude: 105.8542, title: "Hồ Gươm", address: "Hoàn Kiếm, Hà Nội" };

function setup() {
	const f = new ChatFixture();
	const lan = f.addUser("Lan Anh", { username: "lananh" });
	const chat = f.createChat(ChatType.GROUP, "Hẹn hò", [f.selfId, lan]);
	f.send(lan, chat, "Gặp ở đâu?");
	return { f, lan, chat };
}

async function open(f: ChatFixture, chat: number) {
	renderMessaging(f, `/c/${chat}`);
	const log = await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
	await within(log).findByText("Gặp ở đâu?", {}, LONG);
	return log;
}

function cardOf(element: HTMLElement): HTMLElement {
	const card = element.closest<HTMLElement>(".share-card");
	if (card === null) throw new Error("no card");
	return card;
}

describe("shared places and contacts", () => {
	it("builds the map link and the coordinates of a point", () => {
		expect(mapUrl(venue)).toBe("https://www.openstreetmap.org/?mlat=21.028500&mlon=105.854200#map=16/21.028500/105.854200");
		expect(coordinates({ latitude: -33.8688, longitude: 151.2093, title: "", address: "" })).toBe("-33.86880, 151.20930");
	});

	it("shows a venue with its name, address and a map link that opens in a new tab", async () => {
		const { f, lan, chat } = setup();
		f.server.sendMessage(lan, chat, "", 0, { location: venue });
		const log = await open(f, chat);
		const card = cardOf(await within(log).findByText("Hồ Gươm", {}, LONG));
		expect(within(card).getByText("Hoàn Kiếm, Hà Nội")).toBeTruthy();
		expect(within(card).getByText("21.02850, 105.85420")).toBeTruthy();
		const link = within(card).getByRole("link", { name: "Mở bản đồ" });
		expect(link.getAttribute("href")).toBe(mapUrl(venue));
		expect(link.getAttribute("target")).toBe("_blank");
		expect(link.getAttribute("rel")).toBe("noopener noreferrer");
		// Not the "unsupported message" bubble a message without text would get.
		expect(within(log).queryByText("Tin này cần phiên bản mới hơn")).toBeNull();
	});

	it("shows a bare point as Vị trí with its coordinates, and a contact with a tel: link", async () => {
		const { f, lan, chat } = setup();
		f.server.sendMessage(lan, chat, "", 0, { location: { latitude: 10.7769, longitude: 106.7009 } });
		f.server.sendMessage(lan, chat, "", 0, { contact: { name: "Minh Trần", phone: "+84 912 345 678" } });
		const log = await open(f, chat);
		const point = cardOf(await within(log).findByText("10.77690, 106.70090", {}, LONG));
		expect(within(point).getByText("Vị trí")).toBeTruthy();
		const contact = cardOf(await within(log).findByText("Minh Trần", {}, LONG));
		const call = within(contact).getByRole("link", { name: "Gọi +84 912 345 678" });
		expect(call.getAttribute("href")).toBe("tel:+84912345678");
		expect(within(contact).getByRole("button", { name: "Sao chép số" })).toBeTruthy();
	});

	it("names a shared place or contact in the chat list", async () => {
		const { f, lan, chat } = setup();
		const other = f.createChat(ChatType.GROUP, "Bạn cũ", [f.selfId, lan]);
		f.server.sendMessage(lan, other, "", 0, { contact: { name: "Minh Trần", phone: "0912" } });
		f.server.sendMessage(lan, chat, "", 0, { location: venue });
		await open(f, chat);
		const list = await screen.findByRole("list", { name: "Danh sách chat" }, LONG);
		await within(list).findByText(/📍 Hồ Gươm/, {}, LONG);
		await within(list).findByText(/👤 Minh Trần/, {}, LONG);
	});
});
