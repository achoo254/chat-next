// The share dialog: a secret link shows its token once, publishing asks for
// a confirm, a memory topic warns before any sharing, «Only me» takes the
// document back, and nothing changes while the knowledge base is read-only.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../src/i18n/i18n.tsx";
import type { KbApi, KbDocument, KbShare, KbStatus } from "../../src/kb/kb-api.ts";
import { KbContext, kbDataFor } from "../../src/kb/kb-data.ts";
import { daysLeft, ShareDialog } from "../../src/kb/kb-share-dialog.tsx";
import { ServicesContext, type Services } from "../../src/messaging/data/services.tsx";

const SELF = 7;
const SITE = "https://kb.example";

const doc: KbDocument = {
	id: "d1",
	ownerId: SELF,
	scope: "personal",
	collectionId: "",
	title: "Lịch trình Đà Lạt",
	kind: "note",
	lang: "vi",
	translationGroupId: "",
	isPublic: false,
	indexable: false,
	hiddenFromAi: false,
	authorName: "",
	sortOrder: 0,
	version: 1,
	tags: [],
	createdAt: 0,
	updatedAt: 0,
	deletedAt: 0,
	purgeAt: 0,
	origin: "human",
	aiModel: "",
	confidence: 0,
	classification: "normal", classificationBy: "",
	file: null,
};

const status: KbStatus = { state: "chat", hold: false, readable: true, writable: true, filesEnabled: true, maxFileBytes: 1, trashDays: 30, officeOrigin: "", shareOrigin: SITE };

function fake(initial: Partial<KbShare> = {}) {
	let state: KbShare = { isPublic: false, indexable: false, link: null, inMemory: false, ...initial };
	const share = vi.fn(() => Promise.resolve(state));
	const setPublication = vi.fn((_id: string, isPublic: boolean, indexable: boolean) => {
		state = { ...state, isPublic, indexable, link: isPublic ? state.link : null };
		return Promise.resolve(state);
	});
	const createShareLink = vi.fn(() => {
		state = { ...state, link: { last4: "wxyz", createdAt: 0, expiresAt: Date.now() / 1000 + 7 * 86_400 } };
		return Promise.resolve({ token: "TOKEN_abcwxyz", share: state });
	});
	const revokeShareLink = vi.fn(() => {
		state = { ...state, link: null };
		return Promise.resolve(state);
	});
	const api = { share, setPublication, createShareLink, revokeShareLink, document: () => new Promise(() => undefined), documents: () => new Promise(() => undefined) } as unknown as KbApi;
	return { api, setPublication, createShareLink, revokeShareLink };
}

function show(api: KbApi, override: Partial<KbStatus> = {}, document: KbDocument = doc) {
	const services = { toasts: { show: () => undefined } } as unknown as Services;
	return render(
		<I18nProvider>
			<ServicesContext value={services}>
				<KbContext value={{ api, data: kbDataFor(api), selfId: SELF, status: { ...status, ...override } }}>
					<ShareDialog document={document} onClose={() => undefined} />
				</KbContext>
			</ServicesContext>
		</I18nProvider>,
	);
}

const toggle = (name: RegExp) => screen.getByRole<HTMLInputElement>("switch", { name });
const disabled = (el: HTMLElement) => (el as HTMLInputElement | HTMLButtonElement).disabled;

afterEach(() => {
	document.body.replaceChildren();
});

describe("ShareDialog", () => {
	it("makes a secret link and shows it once, on the share site", async () => {
		const f = fake();
		show(f.api);
		await waitFor(() => expect(disabled(toggle(/Link bí mật/))).toBe(false));
		fireEvent.click(toggle(/Link bí mật/));
		await waitFor(() => expect(screen.getByDisplayValue(`${SITE}/l/TOKEN_abcwxyz`)).toBeTruthy());
		expect(f.createShareLink).toHaveBeenCalledWith("d1", "7d");
		expect(screen.getByText(/còn hiệu lực 7 ngày/)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Thu hồi link" }));
		await waitFor(() => expect(f.revokeShareLink).toHaveBeenCalled());
		await waitFor(() => expect(screen.queryByDisplayValue(`${SITE}/l/TOKEN_abcwxyz`)).toBeNull());
	});

	it("asks for a confirm before publishing, and «Only me» takes it back", async () => {
		const f = fake();
		show(f.api);
		await waitFor(() => expect(disabled(toggle(/^Công khai/))).toBe(false));
		expect(disabled(toggle(/Cho Google tìm/))).toBe(true);
		fireEvent.click(toggle(/^Công khai/));
		expect(f.setPublication).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Đăng công khai" }));
		await waitFor(() => expect(f.setPublication).toHaveBeenCalledWith("d1", true, false, expect.any(String)));
		await waitFor(() => expect(disabled(toggle(/Cho Google tìm/))).toBe(false));
		expect(screen.getByRole("link", { name: "Xem như người ngoài" }).getAttribute("href")).toBe(`${SITE}/d/d1`);
		fireEvent.click(screen.getByRole("button", { name: "Chỉ mình tôi" }));
		await waitFor(() => expect(f.setPublication).toHaveBeenLastCalledWith("d1", false, false, expect.any(String)));
	});

	it("warns before sharing a memory topic, and cancelling shares nothing", async () => {
		const f = fake({ inMemory: true });
		show(f.api);
		await waitFor(() => expect(disabled(toggle(/Link bí mật/))).toBe(false));
		fireEvent.click(toggle(/Link bí mật/));
		expect(screen.getByRole("alert").textContent).toMatch(/nhạy cảm/);
		fireEvent.click(screen.getByRole("button", { name: "Huỷ" }));
		expect(f.createShareLink).not.toHaveBeenCalled();
		fireEvent.click(toggle(/Link bí mật/));
		fireEvent.click(screen.getByRole("button", { name: "Tôi đã đọc lại, vẫn chia sẻ" }));
		await waitFor(() => expect(f.createShareLink).toHaveBeenCalled());
	});

	it("changes nothing while the knowledge base is read-only", async () => {
		const f = fake({ isPublic: true });
		show(f.api, { writable: false });
		await waitFor(() => expect(screen.getByText(/chỉ cho đọc/)).toBeTruthy());
		expect(disabled(toggle(/Link bí mật/))).toBe(true);
		expect(disabled(toggle(/^Công khai/))).toBe(true);
		expect(disabled(screen.getByRole("button", { name: "Chỉ mình tôi" }))).toBe(true);
	});

	it("locks publishing and links of a confidential document and says why, while taking a share back stays open", async () => {
		const f = fake({ isPublic: true });
		show(f.api, {}, { ...doc, classification: "confidential" });
		await waitFor(() => expect(screen.getByText(/mức Bảo mật/)).toBeTruthy());
		await waitFor(() => expect(disabled(screen.getByRole("button", { name: "Chỉ mình tôi" }))).toBe(false));
		expect(disabled(toggle(/Link bí mật/))).toBe(true);
		expect(disabled(toggle(/Cho Google tìm/))).toBe(true);
		// The public switch still turns publication off.
		expect(disabled(toggle(/^Công khai/))).toBe(false);
		fireEvent.click(toggle(/^Công khai/));
		await waitFor(() => expect(f.setPublication).toHaveBeenCalledWith("d1", false, false, expect.any(String)));
		await waitFor(() => expect(disabled(toggle(/^Công khai/))).toBe(true));
		expect(f.createShareLink).not.toHaveBeenCalled();
	});

	it("shows the path alone while the share site is off", async () => {
		const f = fake();
		show(f.api, { shareOrigin: "" });
		await waitFor(() => expect(disabled(toggle(/Link bí mật/))).toBe(false));
		expect(screen.getByText(/chưa mở/)).toBeTruthy();
		fireEvent.click(toggle(/Link bí mật/));
		await waitFor(() => expect(screen.getByDisplayValue("/l/TOKEN_abcwxyz")).toBeTruthy());
	});

	it("counts the days a link has left", () => {
		expect(daysLeft(0)).toBe(0);
		expect(daysLeft(1000 + 86_400 * 2 + 5, 1000)).toBe(3);
		expect(daysLeft(500, 1000)).toBe(1);
	});
});
