// «Hỏi AI» about documents: the picker lists only what AI may read (not a
// document hidden by itself or by its collection, not the trash), finds
// titles without accents, adds a document as its id, version and title, takes
// at most five per question and takes a chosen one off again.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { AskedDoc } from "../../src/machines/chat-question.ts";
import { I18nProvider } from "../../src/i18n/i18n.tsx";
import type { KbCollection, KbDocument } from "../../src/kb/kb-api.ts";
import KbAskDocs, { MAX_ASKED_DOCS } from "../../src/kb/kb-ask-docs.tsx";
import { KbBesideContext } from "../../src/kb/kb-beside-context.ts";
import { KbAnchor } from "../../src/machines/cards/kb-sources.tsx";
import { ServicesContext, type Services } from "../../src/messaging/data/services.tsx";

function doc(over: Partial<KbDocument> & { id: string; title: string }): KbDocument {
	return {
		ownerId: 7,
		scope: "personal",
		collectionId: "",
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
		updatedAt: 1_000_000,
		deletedAt: 0,
		purgeAt: 0,
		origin: "human",
		aiModel: "",
		confidence: 0,
		classification: "normal",
		classificationBy: "",
		file: null,
		...over,
	};
}

const collection = (over: Partial<KbCollection> & { id: string }): KbCollection => ({ parentId: "", name: "Bộ", sortOrder: 0, hiddenFromAi: false, purpose: "", createdAt: 0, updatedAt: 0, ...over });

const documents = [
	doc({ id: "a", title: "Cấu hình mạng", version: 3 }),
	doc({ id: "b", title: "Bí mật tự ẩn", hiddenFromAi: true }),
	doc({ id: "c", title: "Trong bộ ẩn", collectionId: "hid" }),
	doc({ id: "d", title: "Đã xoá", deletedAt: 5 }),
	doc({ id: "e", title: "Lịch bảo trì" }),
];
const collections = [collection({ id: "hid", name: "Kín", hiddenFromAi: true })];

vi.mock("../../src/kb/kb-client.ts", () => ({
	kbClient: () => ({ documents: () => Promise.resolve(documents), collections: () => Promise.resolve(collections) }),
}));

function Harness({ start = [], onChange }: { start?: readonly AskedDoc[]; onChange?: (docs: readonly AskedDoc[]) => void }) {
	const [docs, setDocs] = useState<readonly AskedDoc[]>(start);
	return (
		<KbAskDocs
			docs={docs}
			disabled={false}
			onChange={(next) => {
				setDocs(next);
				onChange?.(next);
			}}
		/>
	);
}

function show(props: Parameters<typeof Harness>[0] = {}) {
	const services = { transport: {} } as unknown as Services;
	return render(
		<I18nProvider>
			<ServicesContext value={services}>
				<Harness {...props} />
			</ServicesContext>
		</I18nProvider>,
	);
}

async function openPicker() {
	fireEvent.click(await screen.findByRole("button", { name: /Tài liệu/ }));
	return screen.findByRole("dialog");
}

describe("ask AI about documents", () => {
	it("lists only what AI may read and finds a title without accents", async () => {
		show();
		const dialog = await openPicker();
		await within(dialog).findByText("Cấu hình mạng");
		expect(within(dialog).getByText("Lịch bảo trì")).toBeTruthy();
		for (const hidden of ["Bí mật tự ẩn", "Trong bộ ẩn", "Đã xoá"]) expect(within(dialog).queryByText(hidden)).toBeNull();
		fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "cau hinh" } });
		expect(within(dialog).getByText("Cấu hình mạng")).toBeTruthy();
		expect(within(dialog).queryByText("Lịch bảo trì")).toBeNull();
	});

	it("adds a document by id, version and title, and takes it off from its chip", async () => {
		const changes: (readonly AskedDoc[])[] = [];
		show({ onChange: (docs) => changes.push(docs) });
		const dialog = await openPicker();
		fireEvent.click(await within(dialog).findByRole("checkbox", { name: /Cấu hình mạng/ }));
		expect(changes.at(-1)).toEqual([{ id: "a", version: 3, title: "Cấu hình mạng" }]);
		fireEvent.click(within(dialog).getByRole("button", { name: /Xong/ }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		const chips = screen.getByRole("list", { name: "Tài liệu hỏi AI" });
		expect(within(chips).getByText("Cấu hình mạng")).toBeTruthy();
		fireEvent.click(within(chips).getByRole("button", { name: /Bỏ «Cấu hình mạng»/ }));
		expect(changes.at(-1)).toEqual([]);
	});

	it("takes at most five documents a question", async () => {
		const full: AskedDoc[] = Array.from({ length: MAX_ASKED_DOCS }, (_, i) => ({ id: `x${String(i)}`, version: 1, title: `Đã chọn ${String(i)}` }));
		show({ start: full });
		const dialog = await openPicker();
		const row = await within(dialog).findByRole("checkbox", { name: /Cấu hình mạng/ });
		expect((row as HTMLButtonElement).disabled).toBe(true);
		expect(within(dialog).getByText(/Tối đa 5 tài liệu/)).toBeTruthy();
	});
});

describe("documents beside the conversation", () => {
	it("opens a chosen document beside the conversation from its chip, inside the AI panel", async () => {
		const opened: string[] = [];
		const services = { transport: {} } as unknown as Services;
		render(
			<I18nProvider>
				<ServicesContext value={services}>
					<KbBesideContext value={(id) => opened.push(id)}>
						<KbAskDocs docs={[{ id: "a", version: 3, title: "Cấu hình mạng" }]} onChange={() => undefined} disabled={false} />
					</KbBesideContext>
				</ServicesContext>
			</I18nProvider>,
		);
		fireEvent.click(await screen.findByRole("button", { name: "Cấu hình mạng" }));
		expect(opened).toEqual(["a"]);
	});

	it("reads a source of an answer beside the conversation; other actions and modified clicks go on as before", () => {
		const opened: string[] = [];
		const target = { href: "/kb/d/0f1e2d3c-4b5a-4968-8776-655443322110", inApp: true, documentId: "0f1e2d3c-4b5a-4968-8776-655443322110" };
		render(
			<I18nProvider>
				<KbBesideContext value={(id) => opened.push(id)}>
					<KbAnchor target={target}>Đọc</KbAnchor>
					<KbAnchor target={target} href={`${target.href}/present`}>
						Trình chiếu
					</KbAnchor>
				</KbBesideContext>
			</I18nProvider>,
		);
		fireEvent.click(screen.getByRole("link", { name: "Đọc" }), { metaKey: true });
		expect(opened).toEqual([]);
		fireEvent.click(screen.getByRole("link", { name: "Đọc" }));
		expect(opened).toEqual([target.documentId]);
		fireEvent.click(screen.getByRole("link", { name: "Trình chiếu" }));
		expect(opened).toEqual([target.documentId]);
	});
});
