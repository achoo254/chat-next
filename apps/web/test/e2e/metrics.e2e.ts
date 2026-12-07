// Metric boards (ADR 0036), the screens of phase 4: the «Kinh doanh» entry,
// a board, «Thêm nguồn» from a group of the user (pick and filter, teach a
// template by clicking numbers, bind to metrics), the figures it reads, the
// chip under the message, the group's «Nguồn dữ liệu» block, and the
// layout rules: the dialog does not scroll at 1366×768, and on a phone it is
// full screen with a bottom bar of five. Then the other kinds of source: a
// CSV file taught on its grid, read, and its «Xem gốc»; a webhook that
// takes JSON at its URL and stops at the old URL once changed; a manual
// source's note and entry log. Only Chi (the stack's operator) is on
// METRICS_OWNER_IDS; An never sees any of it. Every number is made up.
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
	await add.getByRole("button", { name: /^Nhóm chat/ }).waitFor();
	assert.deepEqual(await fits(page), { scrolls: false, footInView: true, sideways: false }, "step 1 at 1366×768");
	await add.getByRole("button", { name: /^Nhóm chat/ }).click();
	await add.getByRole("option", { name: GROUP }).click();
	await add.getByRole("button", { name: "Người gửi cụ thể…" }).click();
	await add.getByRole("checkbox", { name: "Chi" }).check();
	await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR ?? "/tmp"}/metrics-add-step2.png` });
	assert.deepEqual(await fits(page), { scrolls: false, footInView: true, sideways: false }, "step 2 at 1366×768");
	await add.getByRole("button", { name: "Tạo nguồn và tiếp" }).click();

	await add.getByRole("button", { name: "120 tr" }).click();
	await add.getByRole("button", { name: "7", exact: true }).click();
	await add.getByText("Thử với 1 tin gần nhất: 1 khớp, 0 không khớp.").waitFor();
	await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR ?? "/tmp"}/metrics-add-step3.png` });
	assert.deepEqual(await fits(page), { scrolls: false, footInView: true, sideways: false }, "step 3 at 1366×768");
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

const CSV = "Ngày;Đơn hàng;Ghi chú\n24/11/2026;14;thử\n25/11/2026;\"1.006,5\";thử\n";

scenario("File, webhook and manual sources: taught, read, shown at their origin", () => [chi], async () => {
	const { page } = chi;
	const shots = process.env.E2E_SHOTS_DIR ?? "/tmp";
	await page.goto(`${WEB_ORIGIN}/metrics`);
	await page.getByRole("tab", { name: "Nguồn dữ liệu" }).click();

	// A CSV file: upload, click the column header, bind; its figures and «Xem gốc».
	await page.getByRole("button", { name: "Thêm nguồn" }).first().click();
	const add = page.getByRole("dialog", { name: "Thêm nguồn" });
	await add.getByRole("button", { name: /^Tệp/ }).click();
	await add.getByLabel("Tên nguồn").fill("Tệp thử E2E");
	await add.getByRole("button", { name: "Tạo nguồn và tiếp" }).click();
	await add.locator('input[type="file"]').setInputFiles({ name: "so-lieu.csv", mimeType: "text/csv", buffer: Buffer.from(CSV) });
	await add.getByRole("button", { name: "Đơn hàng" }).click();
	await add.getByLabel("Cột ngày").selectOption("Ngày");
	await add.getByText("Bản mới nhất: đọc được 2 số.").waitFor();
	await page.screenshot({ path: `${shots}/metrics-file-teach.png` });
	assert.deepEqual(await fits(page), { scrolls: false, footInView: true, sideways: false }, "file step at 1366×768");
	await add.getByRole("button", { name: "Lưu mẫu và tiếp" }).click();
	await add.getByRole("button", { name: "Xong" }).click();
	await add.waitFor({ state: "detached" });
	const fileCard = page.locator(".mb-src-card", { hasText: "Tệp thử E2E" });
	await fileCard.getByRole("button", { name: "Các bản" }).click();
	const versions = page.getByRole("dialog", { name: /Các bản của/ });
	await versions.getByRole("button", { name: "Đọc bản này" }).click();
	await versions.getByText(/Đã đọc/).waitFor();
	await versions.getByRole("button", { name: "Đóng" }).first().click();
	await page.goto(`${WEB_ORIGIN}/metrics`);
	await page.getByRole("tab", { name: "Số liệu" }).click();
	await page.getByRole("combobox", { name: "Nguồn" }).selectOption({ label: "Tệp thử E2E" });
	const figures = page.locator(".mb-table");
	await figures.getByText("1.006,5").waitFor();
	await figures.getByRole("row", { name: /1\.006,5/ }).getByRole("button", { name: "Xem gốc" }).click();
	const original = page.getByRole("dialog", { name: /Xem gốc/ });
	await original.locator("td.hl", { hasText: "1.006,5" }).waitFor();
	await page.screenshot({ path: `${shots}/metrics-file-origin.png` });
	await original.getByRole("button", { name: "Đóng" }).first().click();

	// A webhook: keys, a JSON post at its URL, a new URL stops the old one.
	await page.goto(`${WEB_ORIGIN}/metrics`);
	await page.getByRole("tab", { name: "Nguồn dữ liệu" }).click();
	await page.getByRole("button", { name: "Thêm nguồn" }).first().click();
	await add.getByRole("button", { name: /^Webhook/ }).click();
	await add.getByLabel("Tên nguồn").fill("Webhook thử E2E");
	await add.getByRole("button", { name: "Tạo nguồn và tiếp" }).click();
	const hookUrl = await add.getByRole("textbox", { name: "URL riêng" }).inputValue();
	assert.match(hookUrl, /\/hook\/m\/[a-z0-9]{12}\/[A-Za-z0-9]{32}$/);
	await add.getByRole("textbox", { name: "Khoá JSON" }).fill("luot_xem");
	await page.screenshot({ path: `${shots}/metrics-webhook-teach.png` });
	assert.deepEqual(await fits(page), { scrolls: false, footInView: true, sideways: false }, "webhook step at 1366×768");
	await add.getByRole("button", { name: "Lưu mẫu và tiếp" }).click();
	await add.getByRole("button", { name: "Xong" }).click();
	await add.waitFor({ state: "detached" });
	const post = (url: string) =>
		page.evaluate(async (u) => (await fetch(u, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"luot_xem": 318, "period": "2026-11-26"}' })).status, url);
	assert.equal(await post(hookUrl), 200);
	const hookCard = page.locator(".mb-src-card", { hasText: "Webhook thử E2E" });
	await hookCard.getByRole("button", { name: "URL riêng" }).click();
	const hook = page.getByRole("dialog", { name: /Webhook · / });
	await hook.getByRole("button", { name: "Đổi URL…" }).click();
	await hook.getByRole("button", { name: "Đổi URL", exact: true }).click();
	await page.getByText("Đã đổi URL.").waitFor();
	assert.equal(await post(hookUrl), 404, "the old URL stops");
	await hook.getByRole("button", { name: "Đóng" }).first().click();

	// A manual source: a note, and the entry log.
	await page.getByRole("button", { name: "Thêm nguồn" }).first().click();
	await add.getByRole("button", { name: /^Nhập tay/ }).click();
	await add.getByLabel("Tên nguồn").fill("Nhập tay E2E");
	await add.getByRole("button", { name: "Tạo nguồn và tiếp" }).click();
	await add.waitFor({ state: "detached" });
	const manualCard = page.locator(".mb-src-card", { hasText: "Nhập tay E2E" });
	await manualCard.getByRole("button", { name: "Ghi chú" }).click();
	const notes = page.getByRole("dialog", { name: /Ghi chú và nhật ký/ });
	await notes.getByLabel("Nội dung").fill("Tuần nghỉ lễ, ít đơn");
	await notes.getByRole("button", { name: "Thêm ghi chú" }).click();
	await notes.getByText("Thêm ghi chú", { exact: false }).last().waitFor();
	await notes.locator(".mb-list-item", { hasText: "Tuần nghỉ lễ, ít đơn" }).waitFor();
	await page.screenshot({ path: `${shots}/metrics-notes.png` });
	await notes.getByRole("button", { name: "Đóng" }).first().click();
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
