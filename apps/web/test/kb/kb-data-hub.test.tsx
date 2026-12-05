// Knowledge as the data hub (ADR 0040) on the real app and client core:
// «Nguồn dữ liệu» with its three groups (business sources hidden while
// metric boards are off, intelligence sources, machines syncing the memory),
// the memory's scopes and their filter, «Tin tình báo» (plain text only,
// marking read, deleting after asking), the hot news banner, and the old
// sources tab of the metric boards leading here. The security news calls are
// replaced by a fake behind the one module that holds them.
import { generateKeyPair } from "@achoo254/chat-remote-protocol";
import { MetricSourceKind, MetricSourceStatus } from "@achoo254/chat-proto/metrics";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemorySqlFactory } from "../../../../packages/core/test/support/node-sql.ts";
import { App } from "../../src/app.tsx";
import { KbError } from "../../src/kb/kb-api.ts";
import type { KbIntelApi, KbIntelBandName, KbIntelFilter, KbIntelItem } from "../../src/kb/kb-intel-api.ts";
import { ChatFixture, fixtureConnector } from "../support/fake-chat.ts";
import { FAKE_NOW, FakeKb } from "../support/fake-kb.ts";
import { FakeMetrics } from "../support/fake-metrics.ts";
import { routerFetch } from "../support/router-fetch.ts";

const LONG = { timeout: 8000 };

/** The user's security news as the fake serves it. */
class FakeIntel implements KbIntelApi {
	items: KbIntelItem[] = [];
	readonly calls: string[] = [];
	failCount = false;
	list(filter: KbIntelFilter): Promise<readonly KbIntelItem[]> {
		this.calls.push("list");
		const rank = (i: KbIntelItem) => (i.band === "hot" ? 0 : 1);
		return Promise.resolve(
			this.items
				.filter((i) => (filter.band === null || i.band === filter.band) && (filter.category === null || i.category === filter.category) && (!filter.unreadOnly || i.readAt === 0))
				.sort((a, b) => rank(a) - rank(b) || b.lastSeenAt - a.lastSeenAt),
		);
	}
	markRead(id: number): Promise<void> {
		this.calls.push(`read:${id}`);
		this.items = this.items.map((i) => (i.id === id && i.readAt === 0 ? { ...i, readAt: FAKE_NOW } : i));
		return Promise.resolve();
	}
	markAllRead(band: KbIntelBandName | null): Promise<number> {
		this.calls.push(`readAll:${band ?? "any"}`);
		let n = 0;
		this.items = this.items.map((i) => {
			if (i.readAt !== 0 || (band !== null && i.band !== band)) return i;
			n += 1;
			return { ...i, readAt: FAKE_NOW };
		});
		return Promise.resolve(n);
	}
	remove(id: number): Promise<void> {
		this.calls.push(`delete:${id}`);
		this.items = this.items.filter((i) => i.id !== id);
		return Promise.resolve();
	}
	unreadHot(): Promise<number> {
		this.calls.push("countHot");
		if (this.failCount) return Promise.reject(new KbError("network"));
		return Promise.resolve(this.items.filter((i) => i.band === "hot" && i.readAt === 0).length);
	}
}

let intel = new FakeIntel();

// The intelligence sources reach the machines through the device's key; tests keep it in memory.
vi.mock("../../src/machines/link/device-keys.ts", () => ({
	deviceKeyStore: () => {
		const key = generateKeyPair();
		return {
			device: () => key,
			renew: () => key,
			seenMachineKey: async () => null,
			rememberMachineKey: async () => undefined,
			forgetMachineKey: async () => undefined,
		};
	},
}));

vi.mock("../../src/kb/kb-intel-api.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/kb/kb-intel-api.ts")>();
	return { ...original, kbIntelClient: () => intel };
});

function item(fields: Partial<KbIntelItem> & Pick<KbIntelItem, "id" | "text">): KbIntelItem {
	return {
		band: "digest",
		category: "trend",
		trust: "sourced",
		score: 70,
		unreadable: false,
		cves: [],
		entities: [],
		linkHosts: [],
		chatCount: 1,
		firstSeenAt: FAKE_NOW - 7200,
		lastSeenAt: FAKE_NOW - 3600,
		readAt: 0,
		...fields,
	};
}

beforeEach(() => {
	intel = new FakeIntel();
});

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

describe("«Nguồn dữ liệu»", () => {
	it("is in Knowledge's column with «Tin tình báo» under it", async () => {
		open(setup(), "/kb/memory");
		const nav = await screen.findByRole("navigation", { name: "Knowledge" }, LONG);
		expect(within(nav).getByRole("link", { name: "Nguồn dữ liệu" }).getAttribute("href")).toBe("/kb/sources");
		expect(within(nav).getByRole("link", { name: "Tin tình báo" }).getAttribute("href")).toBe("/kb/intel");
	});

	it("lists every board's sources, the intelligence sources and the machines syncing the memory", async () => {
		const metrics = new FakeMetrics();
		metrics.boards.push({ id: 1, name: "Doanh thu" }, { id: 2, name: "Kho" });
		metrics.sources.push(
			{ id: 11, boardId: 1, name: "Bán lẻ", kind: MetricSourceKind.MANUAL, status: MetricSourceStatus.SILENT },
			{ id: 21, boardId: 2, name: "Tồn kho", kind: MetricSourceKind.MANUAL },
		);
		const s = setup(metrics);
		s.kb.syncMachines = [
			{ machine: "mac-mini", tools: ["claude", "codex"], harvestedAt: BigInt(FAKE_NOW - 300), harvested: 12, renderedAt: BigInt(FAKE_NOW - 300), rendered: 4, consolidatedAt: 0n, error: "no_ai", seenAt: BigInt(FAKE_NOW - 60), lease: true },
			{ machine: "win-pc", tools: ["antigravity"], harvestedAt: BigInt(FAKE_NOW - 7200), harvested: 3, error: "weird_code" },
		];
		open(s, "/kb/sources");

		const business = await screen.findByRole("region", { name: "Nguồn Kinh doanh" }, LONG);
		const retail = await within(business).findByRole("region", { name: "Doanh thu" }, LONG);
		expect(within(retail).getByText("Bán lẻ")).toBeTruthy();
		// The source's silence shows on its card.
		expect(within(retail).getByText("Im lặng")).toBeTruthy();
		expect(within(retail).getAllByRole("button", { name: /Thêm nguồn/ }).length).toBeGreaterThan(0);
		expect(within(await within(business).findByRole("region", { name: "Kho" }, LONG)).getByText("Tồn kho")).toBeTruthy();

		const intelGroup = screen.getByRole("region", { name: "Nguồn tình báo" });
		expect(within(intelGroup).getByRole("link", { name: "Xem Tin tình báo" }).getAttribute("href")).toBe("/kb/intel");
		expect(await within(intelGroup).findByRole("combobox", { name: "Máy kéo tin" }, LONG)).toBeTruthy();

		const machines = screen.getByRole("region", { name: "Máy đồng bộ trí nhớ" });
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

	it("hides the business sources while metric boards are off, and says how to start syncing when no machine does", async () => {
		const metrics = new FakeMetrics();
		metrics.enabled = false;
		open(setup(metrics), "/kb/sources");
		expect(await screen.findByText("Chưa có máy nào đồng bộ trí nhớ. Cập nhật tunelo trên máy để bắt đầu đồng bộ.", {}, LONG)).toBeTruthy();
		await waitFor(() => expect(metrics.calls).toContain("status"), LONG);
		expect(screen.queryByRole("region", { name: "Nguồn Kinh doanh" })).toBeNull();
		expect(metrics.calls).not.toContain("boards");
	});

	it("takes the old sources tab of a board to Knowledge, and the boards link there", async () => {
		const metrics = new FakeMetrics();
		metrics.boards.push({ id: 1, name: "Doanh thu" });
		open(setup(metrics), "/metrics/1/sources");
		await waitFor(() => expect(window.location.pathname).toBe("/kb/sources"), LONG);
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

describe("«Tin tình báo»", () => {
	function seedNews() {
		intel.items = [
			item({ id: 1, text: "Bản vá cho thư viện X, xem hxxp://tin[.]example/a", cves: ["CVE-2026-1234"], linkHosts: ["tin.example"], chatCount: 3 }),
			item({ id: 2, band: "hot", category: "own", trust: "unverified", score: 95, text: "Tên miền của bạn bị nhắc trong một danh sách rò rỉ https://evil.example/x", lastSeenAt: FAKE_NOW - 7000 }),
		];
	}

	it("shows the hot news first as plain text, never a link, under the strangers' notice", async () => {
		seedNews();
		open(setup(), "/kb/intel");
		const list = await screen.findByRole("list", { name: "Tin tình báo" }, LONG);
		const rows = within(list).getAllByRole("listitem").filter((li) => li.classList.contains("kb-intel-item"));
		expect(rows.map((r) => r.querySelector(".kb-intel-text")?.textContent)).toEqual([
			"Tên miền của bạn bị nhắc trong một danh sách rò rỉ https://evil.example/x",
			"Bản vá cho thư viện X, xem hxxp://tin[.]example/a",
		]);
		expect(list.querySelectorAll("a")).toHaveLength(0);
		expect(rows[0]?.textContent).toContain("Nóng");
		expect(rows[0]?.textContent).toContain("Chưa kiểm chứng");
		expect(rows[1]?.textContent).toContain("3 nhóm nhắc đến");
		expect(rows[1]?.textContent).toContain("CVE-2026-1234");
		expect(rows[1]?.textContent).toContain("Có liên kết tới: tin.example");
		expect(screen.getByRole("note").textContent).toContain("Nội dung do người lạ viết");
		// No banner on the news page itself.
		expect(screen.queryByText(/tin an ninh nóng chưa xem/)).toBeNull();
	});

	it("marks one item read, then all, and deletes one only after asking", async () => {
		seedNews();
		open(setup(), "/kb/intel");
		const list = await screen.findByRole("list", { name: "Tin tình báo" }, LONG);
		const marks = within(list).getAllByRole("button", { name: "Đánh dấu đã xem" });
		expect(marks).toHaveLength(2);
		await userEvent.click(marks[0] as HTMLElement);
		await waitFor(() => expect(within(list).getAllByRole("button", { name: "Đánh dấu đã xem" })).toHaveLength(1), LONG);
		expect(intel.calls).toContain("read:2");

		await userEvent.click(screen.getByRole("button", { name: "Đánh dấu tất cả đã xem" }));
		await waitFor(() => expect(intel.calls).toContain("readAll:any"), LONG);
		await waitFor(() => expect(within(screen.getByRole("list", { name: "Tin tình báo" })).queryAllByRole("button", { name: "Đánh dấu đã xem" })).toHaveLength(0), LONG);

		await userEvent.click(within(screen.getByRole("list", { name: "Tin tình báo" })).getAllByRole("button", { name: "Xoá" })[0] as HTMLElement);
		const dialog = await screen.findByRole("dialog", {}, LONG);
		expect(within(dialog).getByText("Xoá tin này?")).toBeTruthy();
		expect(intel.calls.some((c) => c.startsWith("delete:"))).toBe(false);
		await userEvent.click(within(dialog).getByRole("button", { name: "Xoá" }));
		await waitFor(() => expect(intel.calls).toContain("delete:2"), LONG);
		await waitFor(() => expect(screen.queryByText(/Tên miền của bạn/)).toBeNull(), LONG);
	});

	it("filters by band and unread", async () => {
		seedNews();
		intel.items = intel.items.map((i) => (i.id === 1 ? { ...i, readAt: FAKE_NOW } : i));
		open(setup(), "/kb/intel");
		await screen.findByRole("list", { name: "Tin tình báo" }, LONG);
		await userEvent.selectOptions(screen.getByRole("combobox", { name: "Mức tin" }), "digest");
		await waitFor(() => expect(screen.queryByText(/Tên miền của bạn/)).toBeNull(), LONG);
		await userEvent.click(screen.getByRole("checkbox", { name: "Chỉ tin chưa xem" }));
		expect(await screen.findByText("Không có tin nào khớp bộ lọc.", {}, LONG)).toBeTruthy();
	});
});

describe("the hot news banner", () => {
	it("says how many hot items wait and marks them read when closed", async () => {
		intel.items = [item({ id: 5, band: "hot", text: "a" }), item({ id: 6, band: "hot", text: "b" }), item({ id: 7, text: "c" })];
		open(setup(), "/kb/memory");
		expect(await screen.findByText("Có 2 tin an ninh nóng chưa xem", {}, LONG)).toBeTruthy();
		expect(screen.getByRole("link", { name: "Xem tin" }).getAttribute("href")).toBe("/kb/intel");
		await userEvent.click(screen.getByRole("button", { name: "Đóng và đánh dấu tin nóng đã xem" }));
		await waitFor(() => expect(screen.queryByText(/tin an ninh nóng chưa xem/)).toBeNull(), LONG);
		expect(intel.calls).toContain("readAll:hot");
		expect(intel.items.find((i) => i.id === 7)?.readAt).toBe(0);
	});

	it("shows nothing when the count cannot be read", async () => {
		intel.items = [item({ id: 5, band: "hot", text: "a" })];
		intel.failCount = true;
		open(setup(), "/kb/memory");
		await screen.findByRole("heading", { name: "Trí nhớ", level: 2 }, LONG);
		await waitFor(() => expect(intel.calls).toContain("countHot"), LONG);
		expect(screen.queryByText(/tin an ninh nóng chưa xem/)).toBeNull();
	});
});
