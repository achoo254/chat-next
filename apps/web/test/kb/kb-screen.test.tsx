// Knowledge inside Chat on the real app and client core, against a fake
// KbService: hidden entirely while the server does not serve it, the pages
// of the sidebar, the reader (passages, hidden-from-AI reason, source
// message), search with its suggestion, the trash, read-only while data
// moves, and «Lưu vào Knowledge» from a message menu.
import { ChatType } from "@achoo254/chat-proto/chats";
import { KbMeaningState, KbState } from "@achoo254/chat-proto/kb";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySqlFactory } from "../../../../packages/core/test/support/node-sql.ts";
import { App } from "../../src/app.tsx";
import { ChatFixture, fixtureConnector } from "../support/fake-chat.ts";
import { FakeKb } from "../support/fake-kb.ts";
import { routerFetch } from "../support/router-fetch.ts";

const LONG = { timeout: 8000 };

const neverIdle = window.requestIdleCallback;

afterEach(() => {
	window.localStorage.clear();
	window.requestIdleCallback = neverIdle;
});

/** The test setup keeps the browser from ever being idle; the sidebar's check of the switch runs when it is. */
function idleSoon(): void {
	window.requestIdleCallback = (run) => window.setTimeout(() => run({ didTimeout: false, timeRemaining: () => 50 }), 0);
}

interface Setup {
	readonly fixture: ChatFixture;
	readonly kb: FakeKb;
}

function setup(): Setup {
	const fixture = new ChatFixture();
	const kb = new FakeKb();
	kb.selfId = fixture.selfId;
	return { fixture, kb };
}

/** Renders the app at `path`; `known` stands for an earlier start that already saw Knowledge on. */
function open({ fixture, kb }: Setup, path: string, known = true): void {
	if (known) window.localStorage.setItem(`kb:access:${fixture.selfId}`, "rw");
	window.history.replaceState(null, "", path);
	const rpcFetch = routerFetch((router) => {
		fixture.routes(router);
		kb.routes(router);
	});
	render(<App rpcFetch={rpcFetch} messagingConnector={fixtureConnector(fixture, async () => new MemorySqlFactory())} />);
}

function seed(s: Setup) {
	const home = s.kb.addCollection("Nhà cửa");
	const papers = s.kb.addCollection("Giấy tờ", { parentId: home.id, hidden: true });
	const phone = s.kb.addDocument("Số điện thoại thợ sửa", "Gọi anh Tư.", { collectionId: home.id, updatedAgo: 86_400 * 8 });
	const heater = s.kb.addDocument(
		"Lịch bảo trì máy nước nóng",
		"> [!TLDR]\n> Xả cặn 6 tháng một lần.\n\n## Các bước\n\n1. **Tắt nguồn** điện\n2. **Mở van** xả\n\n## Ghi lại\n\nXem [[Số điện thoại thợ sửa]].",
		{ collectionId: home.id, updatedAgo: 300, tags: ["bảo trì", "nhà"] },
	);
	const warranty = s.kb.addDocument("Phiếu bảo hành.pdf", "", {
		collectionId: papers.id,
		file: { name: "Phiếu bảo hành.pdf", size: 1_200_000 },
		updatedAgo: 86_400,
	});
	s.kb.link(heater.id, phone.id);
	return { home, papers, phone, heater, warranty };
}

describe("when the server does not serve Knowledge", () => {
	it("shows nothing of it once the server says it is off", async () => {
		const s = setup();
		s.kb.disabled = true;
		idleSoon();
		open(s, "/", true);
		await screen.findByRole("navigation", { name: "Thư mục chat" }, LONG);
		await waitFor(() => expect(s.kb.calls).toContain("status"), { timeout: 6000 });
		await waitFor(() => expect(screen.queryByRole("link", { name: "Knowledge" })).toBeNull(), LONG);
		expect(window.localStorage.getItem(`kb:access:${s.fixture.selfId}`)).toBeNull();
	});

	it("keeps Chat as it was while the previous app still holds the data", async () => {
		const s = setup();
		s.kb.state = KbState.LEGACY;
		open(s, "/kb", false);
		await waitFor(() => expect(window.location.pathname).toBe("/"), LONG);
		await screen.findByRole("navigation", { name: "Thư mục chat" }, LONG);
		expect(screen.queryByRole("link", { name: "Knowledge" })).toBeNull();
	});
});

describe("the sidebar entry", () => {
	it("appears once the server says Knowledge is on, without loading it", async () => {
		const s = setup();
		idleSoon();
		open(s, "/", false);
		await screen.findByRole("navigation", { name: "Thư mục chat" }, LONG);
		expect(screen.queryByRole("link", { name: "Knowledge" })).toBeNull();
		const entry = (await screen.findAllByRole("link", { name: "Knowledge" }, { timeout: 6000 }))[0];
		expect(entry?.getAttribute("href")).toBe("/kb");
		expect(s.kb.calls.filter((c) => c !== "status")).toEqual([]);
	});
});

describe("pages", () => {
	it("lists the latest change first and opens a document from it", async () => {
		const s = setup();
		const { heater } = seed(s);
		open(s, "/kb");
		const list = await screen.findByRole("region", { name: "Gần đây" }, LONG);
		const rows = await within(list).findAllByRole("link", { name: /Lịch bảo trì|Phiếu|Số điện/ }, LONG);
		expect(rows[0]?.textContent).toContain("Lịch bảo trì máy nước nóng");
		expect(rows[0]?.textContent).toContain("Riêng tư");
		// The file in the hidden collection says so in the list.
		expect(rows[1]?.textContent).toContain("Ẩn với AI");
		await userEvent.click(rows[0] as HTMLElement);
		expect(window.location.pathname).toBe(`/kb/d/${heater.id}`);
		expect(await screen.findByRole("heading", { name: "Lịch bảo trì máy nước nóng", level: 1 }, LONG)).toBeTruthy();
	});

	it("reads a document: summary, steps, contents, links, who sees it and AI", async () => {
		const s = setup();
		const { heater, phone } = seed(s);
		open(s, `/kb/d/${heater.id}`);
		await screen.findByRole("heading", { name: "Lịch bảo trì máy nước nóng", level: 1 }, LONG);
		expect(screen.getByRole("note", { name: "Tóm tắt" }).textContent).toContain("Xả cặn");
		expect(document.querySelector("ol.kb-steps")).not.toBeNull();
		const toc = screen.getByRole("navigation", { name: "Mục lục" });
		expect(within(toc).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["#cac-buoc", "#ghi-lai"]);
		const wiki = screen.getAllByRole("link", { name: "Số điện thoại thợ sửa" });
		expect(wiki.every((a) => a.getAttribute("href") === `/kb/d/${phone.id}`)).toBe(true);
		expect(screen.getByText("Chỉ bạn")).toBeTruthy();
		expect(screen.getByText("AI của bạn đọc được bài này.")).toBeTruthy();
		const tags = screen.getByRole("heading", { name: "Thẻ" }).parentElement;
		expect(tags === null ? [] : within(tags).getAllByRole("listitem").map((li) => li.firstChild?.textContent)).toEqual(["bảo trì", "nhà"]);
	});

	it("deletes an empty collection after asking, and offers it only once it is empty", async () => {
		const s = setup();
		const { home } = seed(s);
		const empty = s.kb.addCollection("Cũ", { parentId: home.id });
		open(s, `/kb/c/${home.id}`);
		await screen.findByRole("heading", { name: "Nhà cửa" }, LONG);
		expect(screen.queryByRole("button", { name: "Xoá bộ sưu tập" })).toBeNull();
		await userEvent.click(screen.getByRole("link", { name: "Cũ" }));
		await screen.findByRole("heading", { name: "Cũ" }, LONG);
		await userEvent.click(screen.getByRole("button", { name: "Xoá bộ sưu tập" }));
		const dialog = await screen.findByRole("dialog", { name: "Xoá bộ sưu tập «Cũ»?" }, LONG);
		await userEvent.click(within(dialog).getByRole("button", { name: "Xoá bộ sưu tập" }));
		await waitFor(() => expect(window.location.pathname).toBe(`/kb/c/${home.id}`), LONG);
		expect(s.kb.calls).toContain(`delete-collection:${empty.id}`);
		expect(s.kb.collections.has(empty.id)).toBe(false);
	});

	it("labels a document the AI captured, says where it came from, and marks it reviewed", async () => {
		const s = setup();
		seed(s);
		const captured = s.kb.addDocument("Sửa lỗi kết nối Postgres bị đầy", "> [!TLDR]\n> Tăng pool.", {
			origin: { origin: "ai_session", aiModel: "claude-sonnet-5-5", confidence: 0.8 },
		});
		open(s, `/kb/d/${captured.id}`);
		await screen.findByRole("heading", { name: "Sửa lỗi kết nối Postgres bị đầy", level: 1 }, LONG);
		expect(screen.getByText("AI viết từ một phiên Claude Code hoặc Codex.")).toBeTruthy();
		expect(screen.getByText("Model: claude-sonnet-5-5")).toBeTruthy();
		expect(screen.getByText("Độ tin cậy: 80%")).toBeTruthy();
		expect(screen.getByText("Bạn chưa xem bài này.")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Đánh dấu đã xem" }));
		await waitFor(() => expect(s.kb.calls).toContain(`reviewed:${captured.id}`), LONG);
		expect(await screen.findByText(/^Bạn đã xem /, {}, LONG)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Đánh dấu đã xem" })).toBeNull();
	});

	it("shows no origin for a document a person wrote", async () => {
		const s = setup();
		const { heater } = seed(s);
		open(s, `/kb/d/${heater.id}`);
		await screen.findByRole("heading", { name: "Lịch bảo trì máy nước nóng", level: 1 }, LONG);
		expect(screen.queryByText("Nguồn gốc")).toBeNull();
	});

	it("says why AI cannot read a document and links to the hidden collection", async () => {
		const s = setup();
		const { warranty, papers } = seed(s);
		open(s, `/kb/d/${warranty.id}`);
		expect(await screen.findByText("AI không đọc được bài này. Lý do: bộ sưu tập «Giấy tờ» đang bị ẩn.", {}, LONG)).toBeTruthy();
		expect(screen.getByText("Nội dung đã gửi cho AI trước đó thì không lấy lại được.")).toBeTruthy();
		expect(screen.getByRole("link", { name: "Mở «Giấy tờ»" }).getAttribute("href")).toBe(`/kb/c/${papers.id}`);
		expect(document.querySelector(".kb-file strong")?.textContent).toBe("Phiếu bảo hành.pdf");
	});

	it("hides a document from AI from its menu", async () => {
		const s = setup();
		const { heater } = seed(s);
		open(s, `/kb/d/${heater.id}`);
		await screen.findByRole("heading", { name: "Lịch bảo trì máy nước nóng", level: 1 }, LONG);
		await userEvent.click(screen.getByRole("button", { name: "Thao tác khác" }));
		await userEvent.click(screen.getByRole("button", { name: "Ẩn với AI" }));
		expect(await screen.findByText("AI không đọc được bài này. Lý do: bạn đã ẩn bài với AI.", {}, LONG)).toBeTruthy();
		expect(s.kb.calls).toContain(`hide:${heater.id}:true`);
	});

	it("says a document that cannot be opened cannot be opened, nothing more", async () => {
		const s = setup();
		seed(s);
		open(s, "/kb/d/0f1e2d3c-4b5a-4968-8776-655443322110");
		expect(await screen.findByRole("heading", { name: "Không mở được tài liệu này" }, LONG)).toBeTruthy();
	});

	it("searches «Của tôi» first and offers the server's suggestion", async () => {
		const s = setup();
		seed(s);
		open(s, "/kb/search?q=may%20nuoc%20nong");
		expect(await screen.findByText(/Có phải bạn muốn tìm/, {}, LONG)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Của tôi" }).getAttribute("aria-pressed")).toBe("true");
		await userEvent.click(screen.getByRole("link", { name: "máy nước nóng" }));
		expect(await screen.findByRole("link", { name: /Lịch bảo trì máy nước nóng/ }, LONG)).toBeTruthy();
		expect(s.kb.calls).toContain("search:1:may nuoc nong");
		expect(s.kb.calls).toContain("search:1:máy nước nóng");
	});

	it("lists documents with some of the words apart, as close matches", async () => {
		const s = setup();
		seed(s);
		open(s, "/kb/search?q=l%E1%BB%8Bch%20zzkhongco");
		expect(await screen.findByText(/Không có tài liệu nào chứa đủ mọi từ bạn gõ/, {}, LONG)).toBeTruthy();
		const near = screen.getByRole("region", { name: "Kết quả gần đúng" });
		expect(within(near).getByRole("link", { name: /Lịch bảo trì máy nước nóng/ })).toBeTruthy();
	});

	it("lists the AI machine's documents by meaning apart, leaving out those the keywords found", async () => {
		const s = setup();
		const { phone, heater } = seed(s);
		s.kb.meaning = { state: KbMeaningState.OK, ids: [heater.id, phone.id], delayMs: 0 };
		open(s, "/kb/search?q=b%E1%BA%A3o%20tr%C3%AC");
		const byMeaning = await screen.findByRole("region", { name: "Theo nghĩa" }, LONG);
		expect(within(byMeaning).getByRole("link", { name: /Số điện thoại thợ sửa/ })).toBeTruthy();
		expect(within(byMeaning).queryByRole("link", { name: /Lịch bảo trì máy nước nóng/ })).toBeNull();
		expect(screen.queryByText(/Tìm theo nghĩa sẽ có khi máy AI bật/)).toBeNull();
		expect(s.kb.calls).toContain("meaning:1:bảo trì");
	});

	it("shows keyword results at once and says why there is nothing by meaning", async () => {
		const s = setup();
		seed(s);
		s.kb.meaning = { state: KbMeaningState.NO_PERMISSION, ids: [], delayMs: 300 };
		open(s, "/kb/search?q=b%E1%BA%A3o%20tr%C3%AC");
		expect(await screen.findByRole("link", { name: /Lịch bảo trì máy nước nóng/ }, LONG)).toBeTruthy();
		expect(screen.getByText("Đang tìm theo nghĩa trên máy AI…")).toBeTruthy();
		expect(await screen.findByText(/chạy tunelo login trên máy đó/, {}, LONG)).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Theo nghĩa" })).toBeNull();
	});

	it("keeps the note that search by meaning needs an AI machine while none is on", async () => {
		const s = setup();
		seed(s);
		open(s, "/kb/search?q=b%E1%BA%A3o%20tr%C3%AC");
		expect(await screen.findByRole("link", { name: /Lịch bảo trì máy nước nóng/ }, LONG)).toBeTruthy();
		await waitFor(() => expect(screen.queryByText("Đang tìm theo nghĩa trên máy AI…")).toBeNull(), LONG);
		expect(screen.getByText(/Tìm theo nghĩa sẽ có khi máy AI bật/)).toBeTruthy();
	});

	it("searches a query longer than 8 words by meaning only, without cutting it", async () => {
		const s = setup();
		const { heater } = seed(s);
		s.kb.meaning = { state: KbMeaningState.OK, ids: [heater.id], delayMs: 0 };
		const long = "làm sao để máy nước nóng chạy bền và ít tốn điện";
		open(s, `/kb/search?q=${encodeURIComponent(long)}`);
		const byMeaning = await screen.findByRole("region", { name: "Theo nghĩa" }, LONG);
		expect(within(byMeaning).getByRole("link", { name: /Lịch bảo trì máy nước nóng/ })).toBeTruthy();
		expect(screen.getByText(/chỉ tìm theo nghĩa. Muốn tìm theo từ khoá, rút còn 8 từ/)).toBeTruthy();
		expect(s.kb.calls).toContain(`meaning:1:${long}`);
		expect(s.kb.calls.some((c) => c.startsWith("search:"))).toBe(false);
	});

	it("says a long query needs an AI machine when none is on", async () => {
		const s = setup();
		seed(s);
		open(s, `/kb/search?q=${encodeURIComponent("làm sao để máy nước nóng chạy bền và ít tốn điện")}`);
		expect(await screen.findByText(/mà máy AI đang tắt. Rút còn 8 từ/, {}, LONG)).toBeTruthy();
		expect(screen.queryByText(/Tìm theo nghĩa sẽ có khi máy AI bật/)).toBeNull();
	});

	it("names an untitled note «Không tiêu đề» in the reader's path, never a blank", async () => {
		const s = setup();
		seed(s);
		const blank = s.kb.addDocument("", "Chỉ có nội dung");
		open(s, `/kb/d/${blank.id}`);
		expect(await screen.findByText("Chỉ có nội dung", {}, LONG)).toBeTruthy();
		const here = document.querySelector(".kb-crumb-here");
		expect(here?.textContent).toBe("Không tiêu đề");
	});

	it("adds, suggests and removes a document's tags in the reader", async () => {
		const s = setup();
		const { phone } = seed(s);
		s.kb.addDocument("Danh bạ", "x", { tags: ["thợ sửa"] });
		open(s, `/kb/d/${phone.id}`);
		const input = await screen.findByPlaceholderText("Gõ thẻ rồi Enter", {}, LONG);
		await userEvent.type(input, "khẩn cấp{Enter}");
		await waitFor(() => expect(s.kb.calls).toContain(`tags:${phone.id}:khẩn cấp`));
		expect(await screen.findByRole("button", { name: "Bỏ thẻ «khẩn cấp»" }, LONG)).toBeTruthy();

		await userEvent.click(screen.getByRole("button", { name: "Gợi ý thẻ" }));
		await userEvent.click(await screen.findByRole("button", { name: "Thêm thẻ «thợ sửa»" }, LONG));
		await waitFor(() => expect(s.kb.calls).toContain(`tags:${phone.id}:khẩn cấp|thợ sửa`));
		expect(s.kb.calls).toContain(`suggest-tags:${phone.id}`);

		await userEvent.click(await screen.findByRole("button", { name: "Bỏ thẻ «khẩn cấp»" }, LONG));
		await waitFor(() => expect(s.kb.calls).toContain(`tags:${phone.id}:thợ sửa`));
	});

	it("tags several documents at once from a list", async () => {
		const s = setup();
		const { heater, phone } = seed(s);
		open(s, "/kb");
		await userEvent.click(await screen.findByRole("button", { name: "Chọn" }, LONG));
		await userEvent.click(screen.getByRole("checkbox", { name: "Chọn «Lịch bảo trì máy nước nóng»" }));
		await userEvent.click(screen.getByRole("checkbox", { name: "Chọn «Số điện thoại thợ sửa»" }));
		await userEvent.click(screen.getByRole("button", { name: "Gắn thẻ" }));
		const dialog = await screen.findByRole("dialog", { name: "Gắn thẻ cho 2 tài liệu" }, LONG);
		await userEvent.type(within(dialog).getByRole("textbox", { name: /Thêm thẻ/ }), "nhà cửa");
		await userEvent.click(within(dialog).getByRole("checkbox", { name: "bảo trì" }));
		await userEvent.click(within(dialog).getByRole("button", { name: "Áp dụng" }));
		expect(await screen.findByText("Đã cập nhật thẻ cho 2 tài liệu.", {}, LONG)).toBeTruthy();
		expect(s.kb.calls).toContain(`tags:${heater.id}:nhà|nhà cửa`);
		expect(s.kb.calls).toContain(`tags:${phone.id}:nhà cửa`);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(screen.queryByRole("checkbox", { name: /Chọn «/ })).toBeNull();
	});

	it("restores a document from the trash and deletes another for good after asking", async () => {
		const s = setup();
		const { heater, phone } = seed(s);
		s.kb.moveToTrash(heater.id);
		s.kb.moveToTrash(phone.id);
		open(s, "/kb/trash");
		const restore = await screen.findAllByRole("button", { name: "Khôi phục" }, LONG);
		expect(restore).toHaveLength(2);
		expect(screen.getAllByText(/còn 30 ngày · link chia sẻ đã bị thu hồi/)).toHaveLength(2);
		await userEvent.click(restore[0] as HTMLElement);
		await waitFor(() => expect(s.kb.calls.some((c) => c.startsWith("restore:"))).toBe(true), LONG);
		await waitFor(() => expect(screen.getAllByRole("button", { name: "Khôi phục" })).toHaveLength(1), LONG);
		await userEvent.click(screen.getByRole("button", { name: "Xoá vĩnh viễn" }));
		const confirm = await screen.findByRole("dialog", { name: /Xoá vĩnh viễn «/ });
		expect(within(confirm).getByText(/Bản sao lưu thường còn tối đa 14 ngày/)).toBeTruthy();
		await userEvent.click(within(confirm).getByRole("button", { name: "Xoá vĩnh viễn" }));
		expect(await screen.findByRole("heading", { name: "Thùng rác trống" }, LONG)).toBeTruthy();
		expect(s.kb.calls.filter((c) => c.startsWith("purge:"))).toHaveLength(1);
	});

	it("undoes a memory check's batch from its link, and says how to start a check", async () => {
		const s = setup();
		const topic = s.kb.addTopic("Máy tính", ["2026-03-10: Dùng MacBook Pro M1."]);
		s.kb.undos.set("b1", topic.id);
		open(s, "/kb/memory?undo=b1&review=1");
		const card = await screen.findByRole("region", { name: "Hoàn tác lần kiểm tra trí nhớ vừa rồi?" }, LONG);
		// The token leaves the address at once; nothing is undone before the button.
		await waitFor(() => expect(window.location.search).toBe(""));
		expect(s.kb.calls.some((c) => c.startsWith("undo"))).toBe(false);
		expect(await screen.findByText(/Hỏi AI «kiểm tra trí nhớ»/, {}, LONG)).toBeTruthy();
		await userEvent.click(within(card).getByRole("button", { name: "Hoàn tác" }));
		expect(await within(card).findByText("Đã hoàn tác: các chủ đề đã về như trước lần kiểm tra.", {}, LONG)).toBeTruthy();
	});

	it("is read-only while the data moves in, and says so", async () => {
		const s = setup();
		const { heater } = seed(s);
		s.kb.state = KbState.CHAT_READ;
		open(s, `/kb/d/${heater.id}`);
		expect(await screen.findByText("Tạm thời chỉ xem được", {}, LONG)).toBeTruthy();
		await screen.findByRole("heading", { name: "Lịch bảo trì máy nước nóng", level: 1 }, LONG);
		expect(screen.queryByRole("button", { name: "Thao tác khác" })).toBeNull();
	});

	it("tells plainly when the message a document was saved from is gone", async () => {
		const s = setup();
		seed(s);
		open(s, "/kb/m/999/5");
		expect(await screen.findByRole("heading", { name: "Không mở được tin gốc" }, LONG)).toBeTruthy();
	});
});

describe("«Lưu vào Knowledge»", () => {
	async function openMenuOn(s: Setup, hidden: boolean) {
		const friend = s.fixture.addUser("Thợ điện nước");
		const chatId = s.fixture.createChat(ChatType.PRIVATE, "", [s.fixture.selfId, friend]);
		const seq = s.fixture.send(friend, chatId, "Bảo hành bình chứa 5 năm");
		if (hidden) s.fixture.server.hideDialogFromAi(s.fixture.selfId, chatId, true);
		open(s, `/c/${chatId}`);
		const log = await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
		const target = (await within(log).findByText("Bảo hành bình chứa 5 năm", {}, LONG)).closest<HTMLElement>(".msg");
		if (target === null) throw new Error("message not found");
		fireEvent.contextMenu(target);
		const menu = await screen.findByRole("menu", { name: "Thao tác với tin" });
		await userEvent.click(within(menu).getByRole("menuitem", { name: "Lưu vào Knowledge" }));
		return { chatId, seq, dialog: await screen.findByRole("dialog", { name: "Lưu vào Knowledge" }, LONG) };
	}

	it("saves a message's text into the chosen collection, keeping a link back to it", async () => {
		const s = setup();
		const { home } = seed(s);
		const { chatId, seq, dialog } = await openMenuOn(s, false);
		expect(within(dialog).getByText("Bản lưu vẫn còn khi tin gốc bị xoá.")).toBeTruthy();
		const hide = within(dialog).getByRole("checkbox", { name: /Ẩn với AI/ }) as HTMLInputElement;
		expect(hide.checked).toBe(false);
		await userEvent.selectOptions(await within(dialog).findByLabelText("Bộ sưu tập"), home.id);
		await userEvent.click(within(dialog).getByRole("button", { name: "Lưu" }));
		expect(await within(dialog).findByText(/Đã lưu vào Knowledge/, {}, LONG)).toBeTruthy();
		expect(s.kb.calls).toContain(`save:${chatId}:${seq}:text:${home.id}:false`);
		expect(s.kb.calls.some((c) => c.startsWith("hide:"))).toBe(false);
	});

	it("hides what is saved from a chat hidden from AI, and the user cannot turn that off", async () => {
		const s = setup();
		seed(s);
		const { dialog } = await openMenuOn(s, true);
		const hide = (await within(dialog).findByRole("checkbox", { name: /Ẩn với AI/ }, LONG)) as HTMLInputElement;
		await waitFor(() => expect(hide.checked).toBe(true), LONG);
		expect(hide.disabled).toBe(true);
		expect(within(dialog).getByText("Đang bật vì cuộc trò chuyện này bị ẩn với AI.")).toBeTruthy();
		await userEvent.click(within(dialog).getByRole("button", { name: "Lưu" }));
		expect(await within(dialog).findByText(/Đã lưu vào Knowledge/, {}, LONG)).toBeTruthy();
		expect(s.kb.calls.some((c) => c.startsWith("hide:") && c.endsWith(":true"))).toBe(true);
	});

	it("is not offered while Knowledge does not take writes", async () => {
		const s = setup();
		seed(s);
		const friend = s.fixture.addUser("Thợ điện nước");
		const chatId = s.fixture.createChat(ChatType.PRIVATE, "", [s.fixture.selfId, friend]);
		s.fixture.send(friend, chatId, "Tin bất kỳ");
		s.kb.state = KbState.CHAT_READ;
		window.localStorage.setItem(`kb:access:${s.fixture.selfId}`, "r");
		open(s, `/c/${chatId}`, false);
		const log = await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
		const target = (await within(log).findByText("Tin bất kỳ", {}, LONG)).closest<HTMLElement>(".msg");
		if (target === null) throw new Error("message not found");
		fireEvent.contextMenu(target);
		const menu = await screen.findByRole("menu", { name: "Thao tác với tin" });
		expect(within(menu).queryByRole("menuitem", { name: "Lưu vào Knowledge" })).toBeNull();
	});

	it("is offered beside a file in the chat's shared files, for the kinds Knowledge keeps", async () => {
		const s = setup();
		seed(s);
		s.fixture.enableMedia(2 ** 30);
		const friend = s.fixture.addUser("Thợ điện nước");
		const chatId = s.fixture.createChat(ChatType.PRIVATE, "", [s.fixture.selfId, friend]);
		// The dialog host outlives each test: a message other than the first keeps an earlier test's dialog out.
		s.fixture.send(friend, chatId, "Gửi anh phiếu bảo hành");
		const seq = s.fixture.sendFile(friend, chatId, { kind: "document", name: "Phiếu bảo hành.pdf", mimeType: "application/pdf", bytes: new Uint8Array(64) });
		s.fixture.sendFile(friend, chatId, { kind: "document", name: "cau-hinh.yml", mimeType: "text/yaml", bytes: new Uint8Array(64) });
		open(s, `/c/${chatId}`);
		const info = await screen.findByRole("complementary", { name: "Thông tin" }, LONG);
		await userEvent.click(await within(info).findByRole("button", { name: /^File\s*2$/ }, LONG));
		const panel = await screen.findByRole("tabpanel", {}, LONG);
		expect(within(panel).queryByRole("button", { name: "Lưu vào Knowledge: cau-hinh.yml" })).toBeNull();
		await userEvent.click(await within(panel).findByRole("button", { name: "Lưu vào Knowledge: Phiếu bảo hành.pdf" }, LONG));
		const dialog = await screen.findByRole("dialog", { name: "Lưu vào Knowledge" }, LONG);
		await userEvent.click(within(dialog).getByRole("button", { name: "Lưu" }));
		expect(await within(dialog).findByText(/Đã lưu vào Knowledge/, {}, LONG)).toBeTruthy();
		expect(s.kb.calls.filter((c) => c.startsWith("save:"))).toEqual([expect.stringMatching(new RegExp(`^save:${chatId}:${seq}:file:`))]);
	});
});
