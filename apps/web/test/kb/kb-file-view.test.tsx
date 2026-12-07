// A stored file in the reader: a PDF is shown only when the server checked
// it safe (otherwise its text and download, never a frame of it), and the
// Office editor's save goes up as the next version from the version opened,
// keeping the user's copy apart when another version came since.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../src/i18n/i18n.tsx";
import { KbError, type KbApi, type KbDocument, type KbFile, type KbFileVersion, type KbStatus, type UploadRequest } from "../../src/kb/kb-api.ts";
import { KbContext, kbDataFor } from "../../src/kb/kb-data.ts";
import { FileBox } from "../../src/kb/kb-file-view.tsx";
import { ServicesContext, type Services } from "../../src/messaging/data/services.tsx";

const OFFICE = "https://office.example";
const SELF = 7;

function file(name: string, pdfCheck = ""): KbFile {
	return { id: `f-${name}`, documentId: "d1", name, mime: "application/octet-stream", size: 2048, createdAt: 0, text: { state: "done", status: "complete", missing: [] }, pdfCheck };
}

function doc(f: KbFile, version = 1): KbDocument {
	return {
		id: "d1",
		ownerId: SELF,
		scope: "personal",
		collectionId: "",
		title: f.name,
		kind: "file",
		lang: "vi",
		translationGroupId: "",
		isPublic: false,
		indexable: false,
		hiddenFromAi: false,
		authorName: "",
		sortOrder: 0,
		version,
		tags: [],
		createdAt: 0,
		updatedAt: 0,
		deletedAt: 0,
		purgeAt: 0,
		origin: "human",
		aiModel: "",
		confidence: 0,
		classification: "normal",
		classificationBy: "",
		file: f,
	};
}

const status: KbStatus = { state: "chat", hold: false, readable: true, writable: true, filesEnabled: true, maxFileBytes: 1, trashDays: 30, officeOrigin: OFFICE, shareOrigin: "" };

interface FakeApi {
	readonly api: KbApi;
	readonly fileUrl: ReturnType<typeof vi.fn>;
	readonly fileText: ReturnType<typeof vi.fn>;
	readonly uploadVersion: ReturnType<typeof vi.fn>;
	readonly upload: ReturnType<typeof vi.fn>;
}

function fakeApi(): FakeApi {
	const fileUrl = vi.fn((id: string, inline = false) => Promise.resolve(inline ? `https://media.example/kb/v/${id}` : `https://media.example/kb/d/${id}`));
	const fileText = vi.fn(() => Promise.resolve({ text: "Điều kiện bảo hành bình chứa", state: null }));
	const uploadVersion = vi.fn((_: KbFileVersion) => Promise.reject(new KbError("conflict", "kb_conflict: the document changed; current_version=2")));
	const upload = vi.fn((r: UploadRequest) => Promise.resolve({ document: doc(file(r.file.name)), duplicates: [] }));
	// Only the calls these screens make.
	const api = { fileUrl, fileText, uploadVersion, upload, document: () => new Promise(() => undefined), documents: () => new Promise(() => undefined) } as unknown as KbApi;
	return { api, fileUrl, fileText, uploadVersion, upload };
}

function show(node: ReactNode, api: KbApi, override: Partial<KbStatus> = {}) {
	const services = { toasts: { show: () => undefined } } as unknown as Services;
	return render(
		<I18nProvider>
			<ServicesContext value={services}>
				<KbContext value={{ api, data: kbDataFor(api), selfId: SELF, status: { ...status, ...override } }}>{node}</KbContext>
			</ServicesContext>
		</I18nProvider>,
	);
}

// The editor in the frame says it is ready. The page listens from an effect that runs after the
// frame is in the page, and a slow runner can show the frame first: a "ready" said at that moment
// reaches no one, so a test says it until the page answers. The real editor says it only once it
// has loaded, long after the page listens.
function saysReady(editor: Window) {
	window.dispatchEvent(new MessageEvent("message", { data: { type: "document:ready" }, origin: OFFICE, source: editor }));
}

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

describe("a PDF", () => {
	it("checked safe opens in a frame from its inline URL, only when asked", async () => {
		const fake = fakeApi();
		const { container } = show(<FileBox document={doc(file("Phiếu.pdf", "safe"))} />, fake.api);
		expect(container.querySelector("iframe")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Xem PDF" }));
		const frame = await waitFor(() => {
			const f = container.querySelector<HTMLIFrameElement>("iframe.kb-pdf-frame");
			if (f === null) throw new Error("no frame yet");
			return f;
		});
		expect(fake.fileUrl).toHaveBeenCalledWith("f-Phiếu.pdf", true);
		expect(frame.getAttribute("src")).toBe("https://media.example/kb/v/f-Phiếu.pdf");
		expect(frame.hasAttribute("sandbox")).toBe(false);
	});

	it("with a script shows its text and download, never a frame of it", async () => {
		const fake = fakeApi();
		const { container } = show(<FileBox document={doc(file("Có script.pdf", "active"))} />, fake.api);
		expect(await screen.findByText("Điều kiện bảo hành bình chứa")).toBeTruthy();
		expect(screen.getByText(/có script hoặc hành động tự chạy/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Xem PDF" })).toBeNull();
		expect(screen.getByRole("button", { name: "Tải xuống" })).toBeTruthy();
		expect(container.querySelector("iframe")).toBeNull();
		expect(fake.fileUrl).not.toHaveBeenCalledWith(expect.anything(), true);
	});

	it("that the server refuses to show falls back to its text", async () => {
		const fake = fakeApi();
		fake.fileUrl.mockImplementation(() => Promise.reject(new KbError("pdf_blocked")));
		const { container } = show(<FileBox document={doc(file("Chưa kiểm.pdf", ""))} />, fake.api);
		fireEvent.click(screen.getByRole("button", { name: "Xem PDF" }));
		expect(await screen.findByText("Điều kiện bảo hành bình chứa")).toBeTruthy();
		expect(container.querySelector("iframe")).toBeNull();
	});
});

describe("an Office file", () => {
	it("is only downloaded while no editor is configured", () => {
		const fake = fakeApi();
		show(<FileBox document={doc(file("Kế hoạch.docx"))} />, fake.api, { officeOrigin: "" });
		expect(screen.queryByRole("button", { name: "Mở để sửa" })).toBeNull();
		expect(screen.getByRole("button", { name: "Tải xuống" })).toBeTruthy();
	});

	it("saves as the next version from the one opened, and keeps the user's copy apart on a conflict", async () => {
		const fake = fakeApi();
		const bytes = new Uint8Array([80, 75, 3, 4]).buffer;
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(new Response(bytes))),
		);
		const { container } = show(<FileBox document={doc(file("Kế hoạch.docx"), 1)} />, fake.api);
		// No frame of the editor before the user opens it.
		expect(container.querySelector("iframe")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Mở để sửa" }));
		const frame = await waitFor(() => {
			const f = container.querySelector<HTMLIFrameElement>("iframe.kb-office-frame");
			if (f === null) throw new Error("no frame yet");
			return f;
		});
		expect(frame.getAttribute("src")).toBe(`${OFFICE}/editor?embed=1&embedOrigin=${encodeURIComponent(window.location.origin)}`);
		const editor = frame.contentWindow;
		if (editor === null) throw new Error("no frame window");
		const sent: { id: string; type: string; payload: Record<string, unknown> }[] = [];
		const targets: string[] = [];
		vi.spyOn(editor, "postMessage").mockImplementation(((message: { id: string; type: string; payload: Record<string, unknown> }, target: string) => {
			sent.push(message);
			targets.push(target);
		}) as typeof editor.postMessage);
		const reply = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, origin: OFFICE, source: editor }));

		await waitFor(() => {
			// Said until the page hears it (see saysReady); the page opens the file once.
			saysReady(editor);
			expect(sent.map((m) => m.type)).toEqual(["document:open-buffer"]);
		});
		expect(sent[0]?.payload).toMatchObject({ fileName: "Kế hoạch.docx", readonly: false });
		reply({ type: "document:opened", id: sent[0]?.id, payload: {} });
		const save = await screen.findByRole("button", { name: "Lưu phiên bản mới" });
		await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));

		fireEvent.click(save);
		await waitFor(() => expect(sent.map((m) => m.type)).toEqual(["document:open-buffer", "document:save"]));
		reply({ type: "document:saved", id: sent[1]?.id, payload: { file: new Blob(["mới"]), dirty: false } });
		await waitFor(() => expect(fake.uploadVersion).toHaveBeenCalledTimes(1));
		const version = fake.uploadVersion.mock.calls[0]?.[0] as KbFileVersion;
		expect(version.documentId).toBe("d1");
		expect(version.baseVersion).toBe(1);
		expect(version.file.name).toBe("Kế hoạch.docx");
		expect(version.opId).not.toBe("");
		expect(targets.every((t) => t === OFFICE)).toBe(true);

		// Nothing was overwritten: the user keeps their copy as a document of its own.
		expect(await screen.findByText("Tệp vừa có phiên bản mới từ nơi khác")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Giữ cả hai bản" }));
		await waitFor(() => expect(fake.upload).toHaveBeenCalledTimes(1));
		const copy = fake.upload.mock.calls[0]?.[0] as UploadRequest;
		expect(copy.file.name).toBe("Kế hoạch (bản của bạn).docx");
		expect(copy.keepDuplicate).toBe(true);
		expect(await screen.findByText(/Đã lưu bản của bạn thành một tài liệu mới/)).toBeTruthy();
	});

	it("opens in a dialog of its own and asks again before dropping unsaved changes", async () => {
		const fake = fakeApi();
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(new Response(new Uint8Array([80, 75, 3, 4]).buffer))),
		);
		const { container } = show(<FileBox document={doc(file("Kế hoạch.docx"), 1)} />, fake.api);
		fireEvent.click(screen.getByRole("button", { name: "Mở để sửa" }));
		const frame = await waitFor(() => {
			const f = container.querySelector<HTMLIFrameElement>("dialog.kb-office-modal iframe.kb-office-frame");
			if (f === null) throw new Error("no frame yet");
			return f;
		});
		expect(screen.getByRole("dialog", { name: "Kế hoạch.docx" })).toBeTruthy();
		const editor = frame.contentWindow;
		if (editor === null) throw new Error("no frame window");
		const sent: { id: string; type: string }[] = [];
		vi.spyOn(editor, "postMessage").mockImplementation(((message: { id: string; type: string }) => {
			sent.push(message);
		}) as typeof editor.postMessage);
		const reply = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, origin: OFFICE, source: editor }));
		await waitFor(() => {
			saysReady(editor);
			expect(sent.map((m) => m.type)).toEqual(["document:open-buffer"]);
		});
		reply({ type: "document:opened", id: sent[0]?.id, payload: {} });
		reply({ type: "document:dirty-changed", payload: { dirty: true } });
		expect(await screen.findByText("Có thay đổi chưa lưu")).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "Đóng" }));
		expect(await screen.findByText(/Còn thay đổi chưa lưu/)).toBeTruthy();
		expect(screen.getByRole("dialog", { name: "Kế hoạch.docx" })).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Đóng" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(screen.getByRole("button", { name: "Mở để sửa" })).toBeTruthy();
	});

	it("opens read-only on a phone", async () => {
		const fake = fakeApi();
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(new Response(new Uint8Array([1]).buffer))),
		);
		vi.stubGlobal(
			"matchMedia",
			vi.fn((query: string) => ({ matches: query.includes("max-width: 760px"), media: query, addEventListener: () => undefined, removeEventListener: () => undefined })),
		);
		const { container } = show(<FileBox document={doc(file("Bảng.xlsx"))} />, fake.api);
		fireEvent.click(screen.getByRole("button", { name: "Xem" }));
		const frame = await waitFor(() => {
			const f = container.querySelector<HTMLIFrameElement>("iframe.kb-office-frame");
			if (f === null) throw new Error("no frame yet");
			return f;
		});
		const editor = frame.contentWindow;
		if (editor === null) throw new Error("no frame window");
		const post = vi.spyOn(editor, "postMessage").mockImplementation(() => undefined);
		await waitFor(() => {
			saysReady(editor);
			expect(post).toHaveBeenCalled();
		});
		expect(post).toHaveBeenCalledTimes(1);
		expect((post.mock.calls[0]?.[0] as { payload: { readonly: boolean } }).payload.readonly).toBe(true);
		expect(screen.queryByRole("button", { name: "Lưu phiên bản mới" })).toBeNull();
	});
});
