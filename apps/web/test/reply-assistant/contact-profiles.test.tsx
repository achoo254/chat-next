// Danh bạ › Telegram and Zalo: the user's contact profiles under the contact
// list, the profile card (the AI part for Telegram only, removing asks
// first), adding a person from a synced private chat's info column with the
// name filled in, and approving suggested people with their roles.
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ConnectRouter } from "@connectrpc/connect";
import { ChatType } from "@achoo254/chat-proto/chats";
import {
	ContactApp,
	ContactCandidateSchema,
	ContactProfileSchema,
	ContactRole,
	OpenItemSchema,
	OpenItemStatus,
	ReplyAssistantService,
	type ContactProfile,
	type UpsertContactProfileRequest,
} from "@achoo254/chat-proto/reply_assistant";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { generateKeyPair, type KeyPair } from "@achoo254/chat-remote-protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app.tsx";
import { MemorySqlFactory } from "../../../../packages/core/test/support/node-sql.ts";
import { ChatFixture, fixtureConnector } from "../support/fake-chat.ts";
import { routerFetch } from "../support/router-fetch.ts";

const LONG = { timeout: 8000 };

class FakeReplyAssistant {
	readonly profiles = new Map<number, ContactProfile>();
	readonly upserts: UpsertContactProfileRequest[] = [];
	readonly deleted: number[] = [];
	candidates: { userId: number; name: string; role: ContactRole }[] = [];
	/** Listing the profiles waits for this. */
	listed: Promise<void> = Promise.resolve();
	lists = 0;

	profile(userId: number, app: ContactApp, displayName: string, role: ContactRole, extra: { department?: string; openItemCount?: number; aiSummary?: string } = {}): void {
		this.profiles.set(userId, create(ContactProfileSchema, { userId: BigInt(userId), app, displayName, role, ...extra }));
	}

	routes(router: ConnectRouter): void {
		router.service(ReplyAssistantService, {
			listContactProfiles: async () => {
				this.lists++;
				await this.listed;
				return { profiles: [...this.profiles.values()] };
			},
			upsertContactProfile: (req) => {
				this.upserts.push(req);
				const profile = create(ContactProfileSchema, { userId: req.userId, app: ContactApp.TELEGRAM, displayName: req.displayName, role: req.role, projects: req.projects });
				this.profiles.set(Number(req.userId), profile);
				return { profile };
			},
			deleteContactProfile: (req) => {
				this.deleted.push(Number(req.userId));
				this.profiles.delete(Number(req.userId));
				return {};
			},
			listOpenItems: (req) => ({
				items: Number(req.profileUserId) === 0 ? [] : [create(OpenItemSchema, { id: 1n, profileUserId: req.profileUserId, text: "Gửi báo cáo tuần", status: OpenItemStatus.OPEN })],
			}),
			listContactCandidates: () => ({
				candidates: this.candidates.map((c) => create(ContactCandidateSchema, { userId: BigInt(c.userId), app: ContactApp.TELEGRAM, name: c.name, messageCount: 12, suggestedRole: c.role })),
			}),
			getChatAnalysis: () => {
				throw new ConnectError("chat_not_telegram: not synced by your own account", Code.PermissionDenied);
			},
		});
	}
}

function renderWith(fixture: ChatFixture, fake: FakeReplyAssistant, path: string) {
	window.history.replaceState(null, "", path);
	const sql = new MemorySqlFactory();
	const rpcFetch = routerFetch((router) => {
		fixture.routes(router);
		fake.routes(router);
	});
	return render(<App rpcFetch={rpcFetch} messagingConnector={fixtureConnector(fixture, async () => sql)} />);
}

let device: KeyPair;

// The machine list is read for the role guesses; this device's key is kept in memory.
vi.mock("../../src/machines/link/device-keys.ts", () => ({
	deviceKeyStore: () => ({
		device: async () => device,
		renew: async () => device,
		seenMachineKey: async () => null,
		rememberMachineKey: async () => undefined,
		forgetMachineKey: async () => undefined,
	}),
}));

beforeEach(async () => {
	window.localStorage.clear();
	device = await generateKeyPair();
});

describe("Danh bạ › Telegram and Zalo", () => {
	it("lists the profiles of each app with role, department and open items", async () => {
		const fixture = new ChatFixture();
		const nam = fixture.addUser("Nam TG");
		const mai = fixture.addUser("Mai Zalo");
		const fake = new FakeReplyAssistant();
		fake.profile(nam, ContactApp.TELEGRAM, "Anh Nam", ContactRole.BOSS, { department: "Kỹ thuật", openItemCount: 2 });
		fake.profile(mai, ContactApp.ZALO, "Chị Mai", ContactRole.FAMILY);
		renderWith(fixture, fake, "/contacts");

		const telegram = await screen.findByRole("list", { name: "Telegram" }, LONG);
		expect(within(telegram).getByRole("link", { name: /Anh Nam/ }).textContent).toContain("Sếp · Kỹ thuật · 2 việc còn mở");
		const zalo = screen.getByRole("list", { name: "Zalo" });
		expect(within(zalo).getByRole("link", { name: /Chị Mai/ }).textContent).toContain("Gia đình");
	});

	it("shows the AI part and open items for Telegram only, and removes a profile only after asking", async () => {
		const fixture = new ChatFixture();
		const nam = fixture.addUser("Nam TG");
		const mai = fixture.addUser("Mai Zalo");
		const fake = new FakeReplyAssistant();
		fake.profile(nam, ContactApp.TELEGRAM, "Anh Nam", ContactRole.BOSS, { aiSummary: "Trưởng nhóm, hay hỏi tiến độ" });
		fake.profile(mai, ContactApp.ZALO, "Chị Mai", ContactRole.FAMILY);
		renderWith(fixture, fake, `/contacts/${nam}`);

		const card = await screen.findByRole("group", { name: "Anh Nam" }, LONG);
		expect(within(card).getByText("Trưởng nhóm, hay hỏi tiến độ")).toBeTruthy();
		expect(await within(card).findByText("Gửi báo cáo tuần", {}, LONG)).toBeTruthy();

		await userEvent.click(within(screen.getByRole("list", { name: "Zalo" })).getByRole("link", { name: /Chị Mai/ }));
		const zaloCard = await screen.findByRole("group", { name: "Chị Mai" }, LONG);
		expect(within(zaloCard).queryByText("AI ghi nhận")).toBeNull();

		await userEvent.click(within(zaloCard).getByRole("button", { name: "Xoá" }));
		const confirm = await screen.findByRole("dialog", { name: "Xoá hồ sơ?" }, LONG);
		expect(fake.deleted).toEqual([]);
		await userEvent.click(within(confirm).getByRole("button", { name: "Xoá" }));
		await waitFor(() => expect(fake.deleted).toEqual([mai]));
	});

	it("adds the other person of a synced Telegram chat from its info column, the name filled in", async () => {
		const fixture = new ChatFixture();
		const nam = fixture.addUser("Nam TG");
		const chatId = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, nam], { externalApp: "telegram" });
		fixture.send(nam, chatId, "Em ơi MR xong chưa?");
		const fake = new FakeReplyAssistant();
		renderWith(fixture, fake, `/c/${chatId}`);

		const info = await screen.findByRole("complementary", { name: "Thông tin" }, LONG);
		await userEvent.click(await within(info).findByRole("button", { name: "Thêm vào danh bạ" }, LONG));
		const dialog = await screen.findByRole("dialog", { name: "Thêm vào danh bạ" }, LONG);
		expect(within(dialog).getByLabelText<HTMLInputElement>("Tên hiển thị").value).toBe("Nam TG");
		await userEvent.click(within(dialog).getByRole("button", { name: "Lưu" }));
		expect(await within(dialog).findByText("Chọn vai", { selector: ".error-text" })).toBeTruthy();
		await userEvent.selectOptions(within(dialog).getByLabelText("Vai"), "boss");
		await userEvent.type(within(dialog).getByLabelText(/Dự án/), "OneDash, Chat");
		await userEvent.click(within(dialog).getByRole("button", { name: "Lưu" }));
		await waitFor(() => expect(fake.upserts).toHaveLength(1));
		expect(fake.upserts[0]).toMatchObject({ userId: BigInt(nam), displayName: "Nam TG", role: ContactRole.BOSS, projects: ["OneDash", "Chat"] });
		expect(fake.upserts[0]?.aiSummary).toBeUndefined();

		// Saved: the same line now says so.
		expect(await within(info).findByRole("button", { name: /Trong danh bạ của bạn/ }, LONG)).toBeTruthy();
		expect(within(info).queryByRole("button", { name: "Thêm vào danh bạ" })).toBeNull();
	});

	it("says a Telegram person is already in Danh bạ, in one line that opens their profile", async () => {
		const fixture = new ChatFixture();
		const nam = fixture.addUser("Nam TG");
		const chatId = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, nam], { externalApp: "telegram" });
		fixture.send(nam, chatId, "Em ơi MR xong chưa?");
		const fake = new FakeReplyAssistant();
		fake.profile(nam, ContactApp.TELEGRAM, "Anh Nam", ContactRole.BOSS);
		renderWith(fixture, fake, `/c/${chatId}`);

		const info = await screen.findByRole("complementary", { name: "Thông tin" }, LONG);
		const line = await within(info).findByRole("button", { name: /Trong danh bạ của bạn/ }, LONG);
		expect(within(info).queryByText("Chưa có trong danh bạ")).toBeNull();
		expect(within(info).queryByRole("button", { name: /Thêm vào danh bạ/ })).toBeNull();
		await userEvent.click(line);
		expect(window.location.pathname).toBe(`/contacts/${nam}`);
		expect(await screen.findByRole("group", { name: "Anh Nam" }, LONG)).toBeTruthy();
	});

	it("offers no «add» before the profiles are in: it could be for someone already added", async () => {
		const fixture = new ChatFixture();
		const nam = fixture.addUser("Nam TG");
		const chatId = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, nam], { externalApp: "telegram" });
		const fake = new FakeReplyAssistant();
		fake.profile(nam, ContactApp.TELEGRAM, "Anh Nam", ContactRole.BOSS);
		let answer = (): void => undefined;
		fake.listed = new Promise((resolve) => {
			answer = resolve;
		});
		renderWith(fixture, fake, `/c/${chatId}`);

		const info = await screen.findByRole("complementary", { name: "Thông tin" }, LONG);
		await within(info).findByRole("button", { name: "Báo cáo" }, LONG);
		await waitFor(() => expect(fake.lists).toBeGreaterThan(0), LONG);
		expect(within(info).queryByRole("button", { name: /Thêm vào danh bạ/ })).toBeNull();
		answer();
		expect(await within(info).findByRole("button", { name: /Trong danh bạ của bạn/ }, LONG)).toBeTruthy();
	});

	it("asks the server who a person with no chat open is from: a Telegram person gets the profile's line, not the contact list's", async () => {
		const fixture = new ChatFixture();
		const nam = fixture.addUser("Nam TG", { externalSource: "telegram" });
		renderWith(fixture, new FakeReplyAssistant(), `/contacts/${nam}`);

		const card = await screen.findByRole("group", { name: "Nam TG" }, LONG);
		await userEvent.click(await within(card).findByRole("button", { name: "Thêm vào danh bạ" }, LONG));
		expect(await screen.findByRole("dialog", { name: "Thêm vào danh bạ" }, LONG)).toBeTruthy();
		expect(within(card).queryByText("Chưa có trong danh bạ")).toBeNull();
		expect(fixture.contacts.has(nam)).toBe(false);
	});

	it("approves the suggested people with their roles", async () => {
		const fixture = new ChatFixture();
		const fake = new FakeReplyAssistant();
		fake.candidates = [
			{ userId: fixture.addUser("Lan"), name: "Lan", role: ContactRole.COLLEAGUE },
			{ userId: fixture.addUser("Hùng"), name: "Hùng", role: ContactRole.OTHER_DEPT },
			{ userId: fixture.addUser("Tú"), name: "Tú", role: ContactRole.UNSPECIFIED },
		];
		renderWith(fixture, fake, "/contacts");

		await userEvent.click(await screen.findByRole("button", { name: "Gợi ý danh bạ" }, LONG));
		const dialog = await screen.findByRole("dialog", { name: "Gợi ý danh bạ" }, LONG);
		const approve = await within(dialog).findByRole("button", { name: "Thêm 2 người" }, LONG);
		expect(within(dialog).getByRole<HTMLInputElement>("checkbox", { name: "Chọn Tú" }).checked).toBe(false);
		await userEvent.selectOptions(within(dialog).getByRole("combobox", { name: "Vai của Hùng" }), "colleague");
		await userEvent.click(approve);
		await waitFor(() => expect(fake.upserts).toHaveLength(2));
		expect(fake.upserts.map((u) => [u.displayName, u.role])).toEqual([
			["Lan", ContactRole.COLLEAGUE],
			["Hùng", ContactRole.COLLEAGUE],
		]);
	});
});
