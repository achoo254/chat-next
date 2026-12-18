// Knowledge's «Trí nhớ AI» and where the collected data went, on the real
// app and client core: the column has no data sources or security news (their
// old addresses fall back to Knowledge's first page), the machines syncing the
// memory show under the topics, and the memory's scopes and their filter.
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySqlFactory } from "../../../../packages/core/test/support/node-sql.ts";
import { App } from "../../src/app.tsx";
import { ChatFixture, fixtureConnector } from "../support/fake-chat.ts";
import { FAKE_NOW, FakeKb } from "../support/fake-kb.ts";
import { routerFetch } from "../support/router-fetch.ts";

const LONG = { timeout: 8000 };

afterEach(() => {
	window.localStorage.clear();
});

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

function open({ fixture, kb }: Setup, path: string): void {
	window.localStorage.setItem(`kb:access:${fixture.selfId}`, "rw");
	window.history.replaceState(null, "", path);
	const rpcFetch = routerFetch((router) => {
		fixture.routes(router);
		kb.routes(router);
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
