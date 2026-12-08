// Knowledge inside Chat on the real app and client core, against a fake
// KbService: hidden entirely while the server does not serve it, the pages
// of the sidebar (no collections or Library: their old addresses go to
// /kb), tags opening their documents, «AI ghi» under «Trí nhớ AI», the reader (passages, hidden-from-AI reason, source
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
	// «AI ghi» turned off for AI: what it holds is hidden from AI too.
	const inbox = s.kb.addInbox({ hidden: true });
	const phone = s.kb.addDocument("Số điện thoại thợ sửa", "Gọi anh Tư.", { updatedAgo: 86_400 * 8 });
	const heater = s.kb.addDocument(
		"Lịch bảo trì máy nước nóng",
		"> [!TLDR]\n> Xả cặn 6 tháng một lần.\n\n## Các bước\n\n1. **Tắt nguồn** điện\n2. **Mở van** xả\n\n## Ghi lại\n\nXem [[Số điện thoại thợ sửa]].",
		{ updatedAgo: 300, tags: ["bảo trì", "nhà"] },
	);
	const warranty = s.kb.addDocument("Phiếu bảo hành.pdf", "", {
		collectionId: inbox.id,
		file: { name: "Phiếu bảo hành.pdf", size: 1_200_000 },
		updatedAgo: 86_400,
	});
	s.kb.link(heater.id, phone.id);
	return { inbox, phone, heater, warranty };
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
		// The file in «AI ghi», turned off for AI, says so in the list.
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

	it("has no collections or Library in its column, and sends their old addresses to Knowledge's first page", async () => {
		const s = setup();
		seed(s);
		open(s, "/kb/search");
		const nav = await screen.findByRole("navigation", { name: "Knowledge" }, LONG);
		const names = within(nav).getAllByRole("link").map((a) => a.textContent);
		expect(names.some((n) => n?.includes("Bộ sưu tập") === true || n?.includes("Thư viện") === true)).toBe(false);
		for (const label of ["Tìm kiếm", "Gần đây", "Mục lục", "Đã ghim", "Tải lên", "Trí nhớ AI", "Thùng rác"]) expect(within(nav).getByRole("link", { name: new RegExp(label) })).toBeTruthy();
		// «Mục lục» comes right after «Gần đây».
		const order = names.map((n) => n ?? "");
		expect(order.findIndex((n) => n.includes("Mục lục"))).toBe(order.findIndex((n) => n.includes("Gần đây")) + 1);
		expect(within(nav).getByRole("link", { name: "Mục lục" }).getAttribute("href")).toBe("/kb/toc");
		await userEvent.click(within(nav).getByRole("button", { name: "Tạo hoặc tải lên" }));
		expect(screen.queryByRole("button", { name: /bộ sưu tập/i })).toBeNull();
	});

	it.each(["/kb/collections", "/kb/library", "/kb/c/0f1e2d3c-4b5a-4968-8776-655443322110"])("sends the removed page %s to /kb", async (path) => {
		const s = setup();
		seed(s);
		open(s, path);
		await waitFor(() => expect(window.location.pathname).toBe("/kb"), LONG);
		expect(await screen.findByRole("region", { name: "Gần đây" }, LONG)).toBeTruthy();
	});

	it("lists every tag on the search page and a tag's documents, Library articles included", async () => {
		const s = setup();
		seed(s);
		// Both had the collection «Nhà cửa», which became their tag.
		const mine = s.kb.addDocument("Hợp đồng thuê nhà", "x", { tags: ["Nhà cửa"] });
		const article = s.kb.addDocument("Docker cơ bản", "x", { library: true, tags: ["Nhà cửa"] });
		open(s, "/kb/search");
		const index = await screen.findByRole("region", { name: "Duyệt theo thẻ" }, LONG);
		await userEvent.click(within(index).getByRole("link", { name: /^Nhà cửa/ }));
		expect(window.location.search).toBe("?tag=Nh%C3%A0%20c%E1%BB%ADa");
		expect(await screen.findByRole("heading", { name: "Thẻ «Nhà cửa»" }, LONG)).toBeTruthy();
		const rows = screen.getAllByRole("link", { name: /Docker cơ bản|Hợp đồng thuê nhà/ }).map((a) => a.getAttribute("href"));
		expect(rows).toEqual(expect.arrayContaining([`/kb/d/${article.id}`, `/kb/d/${mine.id}`]));
	});

	it("shows the topic tree as crystals, and a branch with its branches and documents", async () => {
		const s = setup();
		seed(s);
		const rgw = s.kb.addDocument("Sửa RGW chậm", "x", { tags: ["Hạ tầng/Ceph/RGW"], updatedAgo: 20 });
		const ceph = s.kb.addDocument("Thêm OSD", "x", { tags: ["hạ tầng/ceph"], updatedAgo: 10 });
		s.kb.addDocument("VLAN văn phòng", "x", { tags: ["Hạ tầng/Mạng"] });
		s.kb.topicArt = [{ branch: "HẠ TẦNG", crystal: "devops" }];
		open(s, "/kb/toc");
		const grid = await screen.findByRole("list", { name: "Mục lục" }, LONG);
		const infra = within(grid).getByRole("link", { name: /Hạ tầng/ });
		expect(infra.textContent).toContain("3 tài liệu");
		await waitFor(() => expect(infra.querySelector("img")?.getAttribute("src")).toMatch(/crystal-devops-336/), LONG);
		expect(infra.querySelector("img")?.getAttribute("srcset")).toMatch(/crystal-devops\.webp 480w/);
		// A root branch without a chosen crystal gets the one its name suggests.
		expect(within(grid).getByRole("link", { name: /bảo trì/ }).querySelector("img")?.getAttribute("src")).toMatch(/crystal-devops-336/);
		await userEvent.click(infra);
		expect(window.location.search).toBe(`?b=${encodeURIComponent("Hạ tầng")}`);
		expect(await screen.findByRole("heading", { name: "Hạ tầng", level: 2 }, LONG)).toBeTruthy();
		const branches = screen.getByRole("region", { name: "Nhánh con" });
		await userEvent.click(within(branches).getByRole("link", { name: /Ceph/ }));
		expect(await screen.findByRole("heading", { name: "Ceph", level: 2 }, LONG)).toBeTruthy();
		expect(within(screen.getByRole("navigation", { name: "Vị trí trong Mục lục" })).getAllByRole("link").map((a) => a.textContent)).toEqual(["Mục lục", "Hạ tầng"]);
		const docs = screen.getByRole("region", { name: "Bài trong nhánh" });
		expect(within(docs).getAllByRole("link", { name: /Thêm OSD|Sửa RGW|VLAN/ }).map((a) => a.getAttribute("href"))).toEqual([`/kb/d/${ceph.id}`, `/kb/d/${rgw.id}`]);
	});

	it("says a branch that is gone is gone", async () => {
		const s = setup();
		seed(s);
		open(s, `/kb/toc?b=${encodeURIComponent("Không có/Nhánh này")}`);
		expect(await screen.findByText("Không có nhánh này", {}, LONG)).toBeTruthy();
	});

	it("opens a tag of a document from the reader", async () => {
		const s = setup();
		const { heater } = seed(s);
		open(s, `/kb/d/${heater.id}`);
		const tag = await screen.findByRole("link", { name: "bảo trì" }, LONG);
		expect(tag.getAttribute("href")).toBe("/kb/search?tag=b%E1%BA%A3o%20tr%C3%AC");
	});

	it("keeps «AI ghi» under «Trí nhớ AI», with its documents and the switch that lets AI write there", async () => {
		const s = setup();
		const { inbox, warranty } = seed(s);
		open(s, "/kb/memory");
		const section = await screen.findByRole("region", { name: "AI ghi" }, LONG);
		expect((await within(section).findByRole("link", { name: /Phiếu bảo hành\.pdf/ }, LONG)).getAttribute("href")).toBe(`/kb/d/${warranty.id}`);
		// What AI cannot read is listed there too: here, because «AI ghi» is off.
		const hidden = screen.getByRole("region", { name: "Tài liệu ẩn với AI" });
		expect(await within(hidden).findByRole("link", { name: /Phiếu bảo hành/ }, LONG)).toBeTruthy();
		const capture = (await within(section).findByRole("switch", { name: /Cho AI ghi vào đây/ }, LONG)) as HTMLInputElement;
		expect(capture.checked).toBe(false);
		await userEvent.click(capture);
		await waitFor(() => expect(s.kb.calls).toContain(`hide-collection:${inbox.id}:false`), LONG);
		await waitFor(() => expect(capture.checked).toBe(true), LONG);
		await waitFor(() => expect(within(hidden).queryByRole("link", { name: /Phiếu bảo hành/ })).toBeNull(), LONG);
	});

	it("labels a document the AI captured and says where it came from, with nothing to review", async () => {
		const s = setup();
		seed(s);
		const captured = s.kb.addDocument("Sửa lỗi kết nối Postgres bị đầy", "> [!TLDR]\n> Tăng pool.", {
			origin: { origin: "ai_session", aiModel: "claude-sonnet-5-5", confidence: 0.8 },
			updatedAgo: 10,
		});
		open(s, "/kb");
		const list = await screen.findByRole("region", { name: "Gần đây" }, LONG);
		const row = await within(list).findByRole("link", { name: /Sửa lỗi kết nối Postgres/ }, LONG);
		expect(row.textContent).toContain("AI viết");
		expect(row.textContent).not.toContain("chưa xem");
		await userEvent.click(row);
		await screen.findByRole("heading", { name: "Sửa lỗi kết nối Postgres bị đầy", level: 1 }, LONG);
		expect(window.location.pathname).toBe(`/kb/d/${captured.id}`);
		expect(screen.getByText("AI viết từ một phiên Claude Code hoặc Codex.")).toBeTruthy();
		expect(screen.getByText("Model: claude-sonnet-5-5")).toBeTruthy();
		expect(screen.getByText("Độ tin cậy: 80%")).toBeTruthy();
		expect(screen.queryByText(/chưa xem/)).toBeNull();
		expect(screen.queryByRole("button", { name: "Đánh dấu đã xem" })).toBeNull();
	});

	it("shows each document's classification and planet, and lets the owner change the level from the menu", async () => {
		const s = setup();
		const { heater } = seed(s);
		s.kb.addDocument("Sổ mật khẩu Wi-Fi", "x", { classification: "confidential", updatedAgo: 10 });
		open(s, "/kb");
		const list = await screen.findByRole("region", { name: "Gần đây" }, LONG);
		const secret = await within(list).findByRole("link", { name: /Sổ mật khẩu Wi-Fi/ }, LONG);
		expect(secret.querySelector(".kb-class-confidential")?.textContent).toContain("Bảo mật");
		expect(secret.querySelector("img.kb-planet")?.getAttribute("alt")).toBe("");
		const heaterRow = within(list).getByRole("link", { name: /Lịch bảo trì/ });
		expect(heaterRow.querySelector(".kb-class-normal")?.textContent).toContain("Thường");
		await userEvent.click(heaterRow);
		await screen.findByRole("heading", { name: "Lịch bảo trì máy nước nóng", level: 1 }, LONG);
		expect(document.querySelector(".kb-article > img.kb-planet")?.getAttribute("aria-hidden")).toBe("true");
		const section = screen.getByRole("heading", { name: "Mức bảo mật" }).parentElement as HTMLElement;
		expect(section.textContent).toContain("Thường");
		expect(section.textContent).toContain("Cố vấn chọn mức");
		await userEvent.click(screen.getByRole("button", { name: "Thao tác khác" }));
		expect(screen.queryByRole("button", { name: "Đổi sang mức Thường" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Đổi sang mức Bảo mật" }));
		await waitFor(() => expect(s.kb.calls).toContain(`classify:${heater.id}:confidential`), LONG);
		await waitFor(() => expect(section.textContent).toContain("Bảo mật"), LONG);
		// The share dialog of a confidential document locks publishing and links, and says why.
		await userEvent.click(screen.getByRole("button", { name: "Chia sẻ" }));
		expect(await screen.findByText(/Bài ở mức Bảo mật nên không công khai/, {}, LONG)).toBeTruthy();
		await waitFor(() => expect(screen.getByRole<HTMLInputElement>("switch", { name: /^Công khai/ }).disabled).toBe(true), LONG);
		expect(screen.getByRole<HTMLInputElement>("switch", { name: /Link bí mật/ }).disabled).toBe(true);
	});

	it("shows no origin for a document a person wrote", async () => {
		const s = setup();
		const { heater } = seed(s);
		open(s, `/kb/d/${heater.id}`);
		await screen.findByRole("heading", { name: "Lịch bảo trì máy nước nóng", level: 1 }, LONG);
		expect(screen.queryByText("Nguồn gốc")).toBeNull();
	});

	it("says why AI cannot read a document in «AI ghi» turned off, and links to it under «Trí nhớ AI»", async () => {
		const s = setup();
		const { warranty } = seed(s);
		open(s, `/kb/d/${warranty.id}`);
		expect(await screen.findByText("AI không đọc được bài này. Lý do: «AI ghi» đang tắt với AI.", {}, LONG)).toBeTruthy();
		expect(screen.getByText("Nội dung đã gửi cho AI trước đó thì không lấy lại được.")).toBeTruthy();
		expect(screen.getByRole("link", { name: "Mở «AI ghi» trong Trí nhớ AI" }).getAttribute("href")).toBe("/kb/memory#ai-inbox");
		expect(document.querySelector(".kb-crumbs a")?.getAttribute("href")).toBe("/kb/memory#ai-inbox");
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

	it("searches «Tất cả» first and offers the server's suggestion", async () => {
		const s = setup();
		seed(s);
		open(s, "/kb/search?q=may%20nuoc%20nong");
		expect(await screen.findByText(/Có phải bạn muốn tìm/, {}, LONG)).toBeTruthy();
		expect(within(screen.getByRole("group", { name: "Tìm ở đâu" })).getByRole("button", { name: "Tất cả" }).getAttribute("aria-pressed")).toBe("true");
		await userEvent.click(screen.getByRole("link", { name: "máy nước nóng" }));
		expect(await screen.findByRole("link", { name: /Lịch bảo trì máy nước nóng/ }, LONG)).toBeTruthy();
		expect(s.kb.calls).toContain("search:3:may nuoc nong");
		expect(s.kb.calls).toContain("search:3:máy nước nóng");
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
		expect(s.kb.calls).toContain("meaning:3:bảo trì");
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
		expect(s.kb.calls).toContain(`meaning:3:${long}`);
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

	it("saves a message's text, keeping a link back to it, with no collection to pick", async () => {
		const s = setup();
		seed(s);
		const { chatId, seq, dialog } = await openMenuOn(s, false);
		expect(within(dialog).getByText("Bản lưu vẫn còn khi tin gốc bị xoá.")).toBeTruthy();
		const hide = within(dialog).getByRole("checkbox", { name: /Ẩn với AI/ }) as HTMLInputElement;
		expect(hide.checked).toBe(false);
		expect(within(dialog).queryByLabelText("Bộ sưu tập")).toBeNull();
		await userEvent.click(within(dialog).getByRole("button", { name: "Lưu" }));
		expect(await within(dialog).findByText(/Đã lưu vào Knowledge/, {}, LONG)).toBeTruthy();
		expect(s.kb.calls).toContain(`save:${chatId}:${seq}:text:false`);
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
