// «Tình báo» on the real app and client core: the rail entry under «Kinh
// doanh» with its hot news badge, the dashboard drawn from every item, its
// empty state, and nothing of it while Knowledge is off. Strangers' text is
// never inside a link. The security news calls are replaced by a fake
// behind the one module that holds them.
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemorySqlFactory } from "../../../../packages/core/test/support/node-sql.ts";
import { App } from "../../src/app.tsx";
import { KbError } from "../../src/kb/kb-api.ts";
import type { KbIntelApi, KbIntelFilter, KbIntelItem } from "../../src/kb/kb-intel-api.ts";
import { ChatFixture, fixtureConnector } from "../support/fake-chat.ts";
import { FAKE_NOW, FakeKb } from "../support/fake-kb.ts";
import { FakeMetrics } from "../support/fake-metrics.ts";
import { routerFetch } from "../support/router-fetch.ts";

const LONG = { timeout: 8000 };

/** The security news as the fake serves it; `disabled` answers like a server with Knowledge off. */
class FakeIntel implements KbIntelApi {
	items: KbIntelItem[] = [];
	disabled = false;
	readonly calls: string[] = [];
	list(filter: KbIntelFilter): Promise<readonly KbIntelItem[]> {
		this.calls.push(`list:${filter.band ?? "any"}:${filter.category ?? "any"}:${String(filter.unreadOnly)}`);
		if (this.disabled) return Promise.reject(new KbError("disabled"));
		return Promise.resolve(this.items);
	}
	markRead(): Promise<void> {
		return Promise.resolve();
	}
	markAllRead(): Promise<number> {
		return Promise.resolve(0);
	}
	remove(): Promise<void> {
		return Promise.resolve();
	}
	unreadHot(): Promise<number> {
		this.calls.push("countHot");
		if (this.disabled) return Promise.reject(new KbError("disabled"));
		return Promise.resolve(this.items.filter((i) => i.band === "hot" && i.readAt === 0).length);
	}
}

let intel = new FakeIntel();

vi.mock("../../src/kb/kb-intel-api.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/kb/kb-intel-api.ts")>();
	return { ...original, kbIntelClient: () => intel };
});

function item(fields: Partial<KbIntelItem> & Pick<KbIntelItem, "id">): KbIntelItem {
	return {
		band: "digest",
		category: "trend",
		trust: "unverified",
		score: 60,
		text: `tin ${fields.id}`,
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

function open(path: string, kb = new FakeKb()): ChatFixture {
	const fixture = new ChatFixture();
	kb.selfId = fixture.selfId;
	const metrics = new FakeMetrics();
	window.localStorage.setItem(`kb:access:${fixture.selfId}`, "rw");
	window.localStorage.setItem(`metrics:access:${fixture.selfId}`, "1");
	window.history.replaceState(null, "", path);
	const rpcFetch = routerFetch((router) => {
		fixture.routes(router);
		kb.routes(router);
		metrics.routes(router);
	});
	render(<App rpcFetch={rpcFetch} messagingConnector={fixtureConnector(fixture, async () => new MemorySqlFactory())} />);
	return fixture;
}

const PHISH = "Nhóm X rao bán dữ liệu, xem tại evil.example/leak";

function sample(): KbIntelItem[] {
	return [
		item({ id: 1, band: "hot", category: "own", trust: "sourced", text: PHISH, cves: ["cve-2026-1234"], entities: ["Fortinet"], linkHosts: ["evil.example"], chatCount: 5 }),
		item({ id: 2, band: "hot", readAt: FAKE_NOW, text: "Lỗ hổng mới trên VPN", cves: ["CVE-2026-1234", "CVE-2026-9999"], entities: ["fortinet"], chatCount: 2 }),
		item({ id: 3, text: "Xu hướng ransomware tuần này", entities: ["LockBit"], linkHosts: ["news.test"], lastSeenAt: FAKE_NOW - 60 }),
		item({ id: 4, unreadable: true, text: "", cves: ["CVE-2026-9999"] }),
	];
}

describe("the «Tình báo» rail entry", () => {
	it("sits right under «Kinh doanh», opens /intel and counts the unread hot news", async () => {
		intel.items = sample();
		open("/contacts");
		const nav = await screen.findByRole("navigation", { name: "Thư mục chat" }, LONG);
		const entry = await within(nav).findByRole("link", { name: /Tình báo/ }, LONG);
		expect(entry.getAttribute("href")).toBe("/intel");
		const business = await within(nav).findByRole("link", { name: "Kinh doanh" }, LONG);
		expect(business.nextElementSibling).toBe(entry);
		expect(await within(entry).findByLabelText("1 tin an ninh nóng chưa xem", {}, LONG)).toBeTruthy();
	});
});

describe("the «Tình báo» dashboard", () => {
	it("sums every item into figures, a chart, rankings and lists of plain text", async () => {
		intel.items = sample();
		open("/intel");
		const figures = await screen.findByRole("region", { name: "Số liệu chính" }, LONG);
		expect(intel.calls).toContain("list:any:any:false");
		const tile = (label: string) => within(figures).getByText(label).parentElement?.textContent ?? "";
		expect(tile("Tin nóng chưa xem")).toContain("1");
		expect(tile("Tổng tin 30 ngày")).toContain("4");
		expect(tile("Về bạn")).toContain("1 về bạn · 3 xu hướng");
		expect(tile("Có nguồn")).toContain("1 có nguồn · 3 chưa kiểm chứng");
		expect(tile("Nhóm nhắc trung bình")).toContain("2,3");
		expect(tile("Nhóm nhắc trung bình")).toContain("Nhiều nhất: 5 nhóm cùng nhắc một tin");

		expect(screen.getByRole("img", { name: /Biểu đồ số tin theo ngày/ })).toBeTruthy();

		const cves = screen.getByRole("region", { name: "CVE nhắc nhiều nhất" });
		expect(within(cves).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["CVE-2026-12342 tin", "CVE-2026-99992 tin"]);
		const entities = screen.getByRole("region", { name: "Thực thể nhắc nhiều nhất" });
		expect(within(entities).getAllByRole("listitem")[0]?.textContent).toBe("Fortinet2 tin");
		const hosts = screen.getByRole("region", { name: "Tên miền nguồn nhiều nhất" });
		expect(within(hosts).getByText("evil.example")).toBeTruthy();

		expect(screen.getByRole("note").textContent).toContain("người lạ");
		const hot = screen.getByRole("region", { name: "Tin nóng" });
		expect(within(hot).getAllByRole("button").map((b) => b.textContent?.slice(0, 12))).toEqual([PHISH.slice(0, 12), "Lỗ hổng mới "]);
		const latest = screen.getByRole("region", { name: "Tin mới nhất" });
		// The unreadable item counts above but shows no text here.
		expect(within(latest).getAllByRole("button")).toHaveLength(1);

		// Strangers' words never sit inside a link.
		for (const link of screen.getAllByRole("link")) {
			for (const words of [PHISH, "evil.example", "Fortinet", "CVE-2026-1234", "Lỗ hổng mới trên VPN"]) expect(link.textContent).not.toContain(words);
		}
		expect(screen.getByRole("link", { name: "Quản lý nguồn tình báo" }).getAttribute("href")).toBe("/kb/sources");
		expect(screen.getByRole("link", { name: "Xem tất cả tin" }).getAttribute("href")).toBe("/kb/intel");

		await userEvent.click(within(hot).getAllByRole("button")[0] as HTMLElement);
		await waitFor(() => expect(window.location.pathname).toBe("/kb/intel"), LONG);
		// The news list opens at the piece of news clicked, marked for a moment.
		const id = new URLSearchParams(window.location.search).get("item") ?? "";
		expect(id).not.toBe("");
		await waitFor(() => {
			const row = document.getElementById(`kb-intel-${id}`);
			expect(row?.dataset.wanted).toBe("true");
			expect(row?.textContent).toContain(PHISH.slice(0, 12));
			expect(document.activeElement).toBe(row);
		}, LONG);
	});

	it("says how to turn sources on when there is no news", async () => {
		open("/intel");
		expect(await screen.findByText(/Chưa có tin nào\. Bật nguồn tình báo ở Knowledge › Nguồn dữ liệu/, {}, LONG)).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Số liệu chính" })).toBeNull();
		expect(screen.getByRole("link", { name: "Quản lý nguồn tình báo" })).toBeTruthy();
	});

	it("shows nothing of it while Knowledge is off for the user", async () => {
		intel.disabled = true;
		const fixture = open("/intel");
		await waitFor(() => expect(window.location.pathname).toBe("/"), LONG);
		const nav = await screen.findByRole("navigation", { name: "Thư mục chat" }, LONG);
		await waitFor(() => expect(within(nav).queryByRole("link", { name: /Tình báo/ })).toBeNull(), LONG);
		expect(window.localStorage.getItem(`kb:access:${fixture.selfId}`)).toBeNull();
	});
});
