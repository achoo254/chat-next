// Knowledge's «Trí nhớ AI» and where the collected data went, on the real
// app and client core: the column has no data sources or security news (their
// old addresses fall back to Knowledge's first page), the machines syncing the
// memory show under the topics, the memory's scopes and their filter, a
// board's sources in its own «Nguồn dữ liệu» tab, and «Dùng làm nguồn tình
// báo» in a synced group's info panel.
import { ChatType } from "@achoo254/chat-proto/chats";
import { MetricSourceKind, MetricSourceStatus } from "@achoo254/chat-proto/metrics";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySqlFactory } from "../../../../packages/core/test/support/node-sql.ts";
import { App } from "../../src/app.tsx";
import { ChatFixture, fixtureConnector } from "../support/fake-chat.ts";
import { FAKE_NOW, FakeKb } from "../support/fake-kb.ts";
import { FakeMetrics } from "../support/fake-metrics.ts";
import { routerFetch } from "../support/router-fetch.ts";

const LONG = { timeout: 8000 };

afterEach(() => {
	window.localStorage.clear();
});

interface Setup {
	readonly fixture: ChatFixture;
	readonly kb: FakeKb;
	readonly metrics: FakeMetrics | null;
}

function setup(metrics: FakeMetrics | null = null): Setup {
	const fixture = new ChatFixture();
	const kb = new FakeKb();
	kb.selfId = fixture.selfId;
	return { fixture, kb, metrics };
}

function open({ fixture, kb, metrics }: Setup, path: string): void {
	window.localStorage.setItem(`kb:access:${fixture.selfId}`, "rw");
	window.history.replaceState(null, "", path);
	const rpcFetch = routerFetch((router) => {
		fixture.routes(router);
		kb.routes(router);
		metrics?.routes(router);
	});
	render(<App rpcFetch={rpcFetch} messagingConnector={fixtureConnector(fixture, async () => new MemorySqlFactory())} />);
}

describe("«Trí nhớ AI»", () => {
	it("is in Knowledge's column, which no longer lists data sources or security news", async () => {
		open(setup(), "/kb/memory");
		const nav = await screen.findByRole("navigation", { name: "Knowledge" }, LONG);
		expect(within(nav).getByRole("link", { name: "Trí nhớ AI" }).getAttribute("href")).toBe("/kb/memory");
		expect(within(nav).queryByRole("link", { name: "Nguồn dữ liệu" })).toBeNull();
		expect(within(nav).queryByRole("link", { name: "Tin tình báo" })).toBeNull();
		expect(await screen.findByText("Tri thức và ngữ cảnh AI tích luỹ, dùng và cập nhật khi làm việc với bạn.", {}, LONG)).toBeTruthy();
	});

	it.each(["/kb/sources", "/kb/intel", "/kb/architecture"])("sends the old address %s to Knowledge's first page", async (path) => {
		open(setup(), path);
		await waitFor(() => expect(window.location.pathname).toBe("/kb"), LONG);
	});

	it.each(["/intel", "/architecture"])("sends the old dashboard %s to the chats", async (path) => {
		open(setup(), path);
		await waitFor(() => expect(window.location.pathname).toBe("/"), LONG);
	});

	it("lists the machines syncing the memory under the topics", async () => {
		const s = setup();
		s.kb.syncMachines = [
			{ machine: "mac-mini", tools: ["claude", "codex"], harvestedAt: BigInt(FAKE_NOW - 300), harvested: 12, renderedAt: BigInt(FAKE_NOW - 300), rendered: 4, consolidatedAt: 0n, error: "no_ai", seenAt: BigInt(FAKE_NOW - 60), lease: true },
			{ machine: "win-pc", tools: ["antigravity"], harvestedAt: BigInt(FAKE_NOW - 7200), harvested: 3, error: "weird_code" },
		];
		open(s, "/kb/memory");

		const machines = await screen.findByRole("region", { name: "Máy đồng bộ trí nhớ" }, LONG);
		const mac = (await within(machines).findByText("mac-mini", { exact: false }, LONG)).closest("li") as HTMLElement;
		expect(mac.textContent).toContain("Claude Code, Codex");
		expect(mac.textContent).toContain("Đang giữ lượt dọn");
		expect(mac.textContent).toContain("Thu: 5 phút trước · 12 mục");
		expect(mac.textContent).toContain("Dọn: chưa chạy");
		expect(within(mac).getByRole("status").textContent).toBe("Máy chưa đăng nhập AI để tự dọn trí nhớ");
		const pc = within(machines).getByText("win-pc", { exact: false }).closest("li") as HTMLElement;
		expect(pc.textContent).toContain("Antigravity");
		expect(pc.textContent).not.toContain("Đang giữ lượt dọn");
		expect(within(pc).getByRole("status").textContent).toBe("Lần chạy gần nhất bị lỗi (weird_code), máy sẽ thử lại");
	});

	it("says how to start syncing when no machine does", async () => {
		open(setup(), "/kb/memory");
		expect(await screen.findByText("Chưa có máy nào đồng bộ trí nhớ. Cập nhật tunelo trên máy để bắt đầu đồng bộ.", {}, LONG)).toBeTruthy();
	});
});

describe("the memory's scopes", () => {
	it("names each topic's scope and filters by general, a repository or a machine", async () => {
		const s = setup();
		s.kb.addTopic("Cách xưng hô", ["Gọi là anh"]);
		s.kb.addTopic("Quy ước repo", ["Dùng pnpm"], { repo: "github.com/acme/app" });
		s.kb.addTopic("Đường dẫn máy", ["Ổ D"], { machine: "win-pc" });
		s.kb.addTopic("Nhóm dự án", ["Họp thứ hai"], { chatId: 7 });
		open(s, "/kb/memory");
		const row = async (title: string) => (await screen.findByRole("link", { name: title }, LONG)).closest("li") as HTMLElement;
		expect((await row("Quy ước repo")).querySelector(".kb-memory-scope")?.textContent).toBe("Repo acme/app");
		expect((await row("Đường dẫn máy")).querySelector(".kb-memory-scope")?.textContent).toBe("Máy win-pc");
		expect((await row("Cách xưng hô")).querySelector(".kb-memory-scope")?.textContent).toBe("Chung");
		expect((await row("Nhóm dự án")).querySelector(".kb-memory-scope")?.textContent).toBe("Hội thoại");

		const filter = screen.getByRole("combobox", { name: "Phạm vi" });
		expect(within(filter).getAllByRole("option").map((o) => o.textContent)).toEqual(["Mọi phạm vi", "Chung", "Repo acme/app", "Máy win-pc"]);
		await userEvent.selectOptions(filter, "repo:github.com/acme/app");
		expect(screen.getByRole("link", { name: "Quy ước repo" })).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Cách xưng hô" })).toBeNull();
		expect(screen.queryByRole("link", { name: "Đường dẫn máy" })).toBeNull();
		await userEvent.selectOptions(filter, "general");
		expect(screen.getByRole("link", { name: "Cách xưng hô" })).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Quy ước repo" })).toBeNull();
		expect(screen.queryByRole("link", { name: "Nhóm dự án" })).toBeNull();
	});
});

describe("a board's sources", () => {
	it("shows them in the board's own «Nguồn dữ liệu» tab", async () => {
		const metrics = new FakeMetrics();
		metrics.boards.push({ id: 1, name: "Doanh thu" });
		metrics.sources.push({ id: 11, boardId: 1, name: "Bán lẻ", kind: MetricSourceKind.MANUAL, status: MetricSourceStatus.SILENT });
		open(setup(metrics), "/metrics/1/sources");
		const board = await screen.findByRole("region", { name: "Doanh thu" }, LONG);
		expect(await within(board).findByText("Bán lẻ", {}, LONG)).toBeTruthy();
		// The source's silence shows on its card.
		expect(within(board).getByText("Im lặng")).toBeTruthy();
		expect(within(board).getAllByRole("button", { name: /Thêm nguồn/ }).length).toBeGreaterThan(0);
		expect(window.location.pathname).toBe("/metrics/1/sources");
		expect(screen.getByRole("tab", { name: "Nguồn dữ liệu" }).getAttribute("aria-selected")).toBe("true");
	});
});

describe("«Dùng làm nguồn tình báo»", () => {
	function syncedGroup(s: Setup): number {
		const other = s.fixture.addUser("Lan");
		return s.fixture.createChat(ChatType.GROUP, "Tin an ninh", [s.fixture.selfId, other], { externalApp: "telegram" });
	}

	it("turns a synced group on as a source of the intelligence bot, then says it is one", async () => {
		const s = setup();
		const chatId = syncedGroup(s);
		open(s, `/c/${chatId}`);
		const info = await screen.findByRole("complementary", { name: "Thông tin nhóm" }, LONG);
		await userEvent.click(await within(info).findByRole("button", { name: "Dùng làm nguồn tình báo" }, LONG));
		await waitFor(() => expect(s.kb.calls).toContain(`intelSource:${chatId}:true`), LONG);
		expect(await within(info).findByText("Đang là nguồn tình báo", {}, LONG)).toBeTruthy();
		expect(s.kb.intelSources.map((x) => [Number(x.chatId), x.title, x.app])).toEqual([[chatId, "Tin an ninh", "telegram"]]);
	});

	it("says a group that already is a source is one, without the button", async () => {
		const s = setup();
		const chatId = syncedGroup(s);
		s.kb.intelSources = [{ chatId: BigInt(chatId), title: "Tin an ninh", app: "telegram" }];
		open(s, `/c/${chatId}`);
		const info = await screen.findByRole("complementary", { name: "Thông tin nhóm" }, LONG);
		expect(await within(info).findByText("Đang là nguồn tình báo", {}, LONG)).toBeTruthy();
		expect(within(info).queryByRole("button", { name: "Dùng làm nguồn tình báo" })).toBeNull();
	});

	it("is offered in a topic's info too, for the whole group", async () => {
		const s = setup();
		const other = s.fixture.addUser("Lan");
		const chatId = s.fixture.createChat(ChatType.GROUP, "Diễn đàn an ninh", [s.fixture.selfId, other], { forum: true, externalApp: "telegram" });
		s.fixture.topics.set(chatId, [{ id: 1, title: "General", iconColor: 0x8e8e93, creatorId: other, pinned: false, closed: false, hidden: false, unreadCount: 0 }]);
		open(s, `/c/${chatId}/t/1`);
		const info = await screen.findByRole("complementary", { name: "Thông tin chủ đề" }, LONG);
		await userEvent.click(await within(info).findByRole("button", { name: "Dùng làm nguồn tình báo" }, LONG));
		await waitFor(() => expect(s.kb.calls).toContain(`intelSource:${chatId}:true`), LONG);
		expect(await within(info).findByText("Đang là nguồn tình báo", {}, LONG)).toBeTruthy();
	});

	it("is not offered for a group of Chat itself", async () => {
		const s = setup();
		const other = s.fixture.addUser("Lan");
		const chatId = s.fixture.createChat(ChatType.GROUP, "Nhóm nhà", [s.fixture.selfId, other]);
		open(s, `/c/${chatId}`);
		const info = await screen.findByRole("complementary", { name: "Thông tin nhóm" }, LONG);
		await within(info).findByText("Ẩn với AI", {}, LONG);
		expect(s.kb.calls).not.toContain("intelSources");
		expect(within(info).queryByRole("button", { name: "Dùng làm nguồn tình báo" })).toBeNull();
	});
});
