// Metric boards (ADR 0036, chat sources only since ADR 0044): the «Kinh
// doanh» entry, a board, «Thêm nguồn» from a group of the user (pick and
// filter, teach a template by clicking numbers, bind to metrics), the
// figures it reads, the chip under the message, the group's «Nguồn dữ liệu»
// block and its «Dùng làm nguồn cho bảng…», and the layout rules: the dialog
// does not scroll at 1366×768, and on a phone it is full screen with a
// bottom bar of five. The webhook URLs boards used to give out answer 410.
// Only Chi (the stack's operator) is on METRICS_OWNER_IDS; An never sees any
// of it. Every number is made up.
//
//   pnpm e2e metrics
import assert from "node:assert/strict";
import { after, before } from "node:test";
import type { Browser, Page } from "playwright";
import { chatInfo, launch, message, scenario, signIn, WEB_ORIGIN, type Person } from "./people.ts";

const GROUP = "Báo cáo thử E2E";
const REPORT = "KPI THÁNG 11/2026\nDoanh thu: 120 tr\nKhách mới: 7";
const BOARD = "Bảng thử E2E";

let browser: Browser;
let chi: Person;
let an: Person;

before(async () => {
	browser = await launch();
	chi = await signIn(browser, "chi", { viewport: { width: 1366, height: 768 } });
	an = await signIn(browser, "an");
});
after(async () => {
	await browser.close();
});

/** Calls the chat's API from the page, with its session (Connect JSON). */
async function rpc(page: Page, method: string, body: object): Promise<Record<string, unknown>> {
	return page.evaluate(
		async ({ method, body }) => {
			const r = await fetch(`/rpc/app.v1.${method}`, {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
				body: JSON.stringify(body),
			});
			if (!r.ok) throw new Error(`${method}: ${r.status} ${await r.text()}`);
			return (await r.json()) as Record<string, unknown>;
		},
		{ method, body },
	);
}

/** The dialog's own box scrolls neither way, and its foot is inside the viewport. */
async function fits(page: Page): Promise<{ scrolls: boolean; footInView: boolean; sideways: boolean }> {
	return page.evaluate(() => {
		const dialog = document.querySelector<HTMLElement>("dialog.mb-add[open]");
		const foot = dialog?.querySelector<HTMLElement>(".dlg-foot");
		if (dialog === null || dialog === undefined || foot === null || foot === undefined) throw new Error("no dialog");
		const r = foot.getBoundingClientRect();
		return {
			scrolls: dialog.scrollHeight > dialog.clientHeight + 1,
			footInView: r.bottom <= window.innerHeight + 1 && r.top >= 0,
			sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
		};
	});
}

scenario("A board reads a group's report with a template taught by clicking its numbers", () => [chi], async () => {
	const { page } = chi;
	const created = await rpc(page, "ChatsService/CreateGroup", { title: GROUP });
	const chatId = (created.chat as { id: string }).id;
	await rpc(page, "MessagesService/SendMessage", { chatId, text: REPORT, randomId: "91" });

	await page.getByRole("navigation", { name: "Thư mục chat" }).getByRole("link", { name: "Kinh doanh" }).click();
	await page.getByRole("button", { name: "Tạo bảng" }).click();
	const create = page.getByRole("dialog", { name: "Tạo bảng" });
	await create.getByLabel("Tên bảng").fill(BOARD);
	await create.getByRole("button", { name: "Tạo bảng" }).click();
	await page.getByRole("combobox", { name: "Bảng theo dõi" }).waitFor();

	await page.getByRole("tab", { name: "Nguồn dữ liệu" }).click();
	await page.getByRole("button", { name: "Thêm nguồn" }).first().click();
	const add = page.getByRole("dialog", { name: "Thêm nguồn" });
	await add.getByRole("option", { name: GROUP }).click();
	await add.getByRole("button", { name: "Người gửi cụ thể…" }).click();
	await add.getByRole("checkbox", { name: "Chi" }).check();
	await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR ?? "/tmp"}/metrics-add-step1.png` });
	assert.deepEqual(await fits(page), { scrolls: false, footInView: true, sideways: false }, "step 1 at 1366×768");
	await add.getByRole("button", { name: "Tạo nguồn và tiếp" }).click();

	await add.getByRole("button", { name: "120 tr" }).click();
	await add.getByRole("button", { name: "7", exact: true }).click();
	await add.getByText("Thử với 1 tin gần nhất: 1 khớp, 0 không khớp.").waitFor();
	await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR ?? "/tmp"}/metrics-add-step2.png` });
	assert.deepEqual(await fits(page), { scrolls: false, footInView: true, sideways: false }, "step 2 at 1366×768");
	await add.getByRole("button", { name: "Lưu mẫu và tiếp" }).click();
	await add.getByRole("button", { name: "Xong" }).click();
	await add.waitFor({ state: "detached" });

	// The source reads the message again with the template: its figure shows.
	await page.goto(`${WEB_ORIGIN}/metrics`);
	await page.getByRole("tab", { name: "Số liệu" }).click();
	const figures = page.locator(".mb-table");
	for (let i = 0; i < 20 && !(await figures.getByText("120 tr").isVisible().catch(() => false)); i++) {
		await page.waitForTimeout(1000);
		await page.getByRole("tab", { name: "Tổng quan" }).click();
		await page.getByRole("tab", { name: "Số liệu" }).click();
	}
	await figures.getByText("120 tr").waitFor();
	await page.getByRole("tab", { name: "Tổng quan" }).click();
	await page.locator(".mb-table").waitFor();
	await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR ?? "/tmp"}/metrics-overview.png` });

	// The chip under the message, and the group's «Nguồn dữ liệu».
	await page.goto(`${WEB_ORIGIN}/c/${chatId}`);
	await message(chi, "Doanh thu").getByRole("button", { name: /Đã đọc 2 số liệu/ }).waitFor({ timeout: 20_000 });
	const info = await chatInfo(chi, "Thông tin nhóm");
	await info.getByText(/đang là nguồn/).waitFor();
});

const KEYWORD_GROUP = "Nhóm từ khoá E2E";

scenario("A group's info panel adds it as a source of a board, and old webhook URLs are gone", () => [chi], async () => {
	const { page } = chi;
	const created = await rpc(page, "ChatsService/CreateGroup", { title: KEYWORD_GROUP });
	const chatId = (created.chat as { id: string }).id;
	await rpc(page, "MessagesService/SendMessage", { chatId, text: "Báo số: Đơn hàng 12", randomId: "92" });

	// «Dùng làm nguồn cho bảng…»: the board, the filter and the days to read back, with this chat already picked.
	await page.goto(`${WEB_ORIGIN}/c/${chatId}`);
	const info = await chatInfo(chi, "Thông tin nhóm");
	await info.getByRole("button", { name: /Dùng làm nguồn cho bảng/ }).click();
	const add = page.getByRole("dialog", { name: "Thêm nguồn" });
	await add.getByRole("option", { name: KEYWORD_GROUP, selected: true }).waitFor();
	await add.getByRole("combobox", { name: "Bảng" }).selectOption({ label: BOARD });
	await add.getByRole("button", { name: "Tin có từ khoá…" }).click();
	await add.getByLabel("Từ khoá").fill("Báo số");
	await add.getByRole("combobox", { name: "Đọc lại tin cũ" }).selectOption({ label: "30 ngày" });
	await add.getByRole("button", { name: "Tạo nguồn và tiếp" }).click();
	await add.getByRole("button", { name: "12", exact: true }).waitFor();
	await add.getByRole("button", { name: "Đóng" }).first().click();
	await add.waitFor({ state: "detached" });
	await info.getByText(/đang là nguồn/).waitFor();

	// The board's sources tab lists chat groups only, each with its status, pause and removal.
	await page.goto(`${WEB_ORIGIN}/metrics`);
	await page.getByRole("tab", { name: "Nguồn dữ liệu" }).click();
	const card = page.locator(".mb-src-card", { hasText: KEYWORD_GROUP });
	await card.getByText("Nhóm chat · chỉ tin có từ khoá «Báo số»").waitFor();
	await card.getByRole("button", { name: "Tạm dừng" }).click();
	await card.getByRole("button", { name: "Chạy lại" }).waitFor();
	await card.getByRole("button", { name: "Gỡ nguồn…" }).click();
	await page.getByRole("dialog", { name: "Gỡ nguồn?" }).getByRole("button", { name: "Gỡ nguồn", exact: true }).click();
	await card.waitFor({ state: "detached" });

	const status = await page.evaluate(
		async () => (await fetch("/hook/m/abcdefghijkl/sometoken", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status,
	);
	assert.equal(status, 410, "an old webhook URL answers 410 Gone");
});

scenario("Nobody off the owners' list sees metric boards", () => [an], async () => {
	const { page } = an;
	await page.reload();
	await page.getByRole("searchbox", { name: /Tìm/ }).first().waitFor();
	await page.waitForTimeout(2500);
	assert.equal(await page.getByRole("link", { name: "Kinh doanh" }).count(), 0);
	await page.goto(`${WEB_ORIGIN}/metrics`);
	await page.waitForURL(`${WEB_ORIGIN}/`);
});

scenario("On a phone: the bottom bar, and «Thêm nguồn» full screen in one column", () => [chi], async () => {
	const phone = await browser.newContext({
		storageState: await chi.context.storageState(),
		viewport: { width: 390, height: 844 },
		isMobile: true,
		hasTouch: true,
		locale: "vi-VN",
		colorScheme: "dark",
	});
	try {
		const page = await phone.newPage();
		await page.goto(`${WEB_ORIGIN}/metrics`);
		const bar = page.getByRole("navigation", { name: "Mục của bảng" });
		await bar.waitFor();
		// Four tabs (the last «Nguồn», the board's sources) and «Thêm».
		assert.equal(await bar.locator(":scope > button, :scope > a, :scope > .mb-more > button").count(), 5);
		await page.locator(".mb-table").waitFor();
		await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR ?? "/tmp"}/metrics-phone-overview.png` });
		await bar.getByRole("button", { name: "Nguồn" }).click();
		await page.getByRole("button", { name: "Thêm nguồn" }).first().click();
		await page.getByRole("dialog", { name: "Thêm nguồn" }).waitFor();
		const box = await page.evaluate(() => {
			const r = document.querySelector("dialog.mb-add[open]")?.getBoundingClientRect();
			return { width: r?.width ?? 0, height: r?.height ?? 0 };
		});
		assert.deepEqual(box, { width: 390, height: 844 }, "full screen");
		const fit = await fits(page);
		assert.equal(fit.footInView, true, "the foot stays on screen");
		assert.equal(fit.sideways, false, "no sideways scroll");
		await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR ?? "/tmp"}/metrics-phone-add.png` });
	} finally {
		await phone.close();
	}
});
