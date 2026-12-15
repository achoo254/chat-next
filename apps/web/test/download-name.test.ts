// @vitest-environment jsdom
import type { MediaRef } from "@achoo254/chat-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatSource } from "../src/messaging/data/source.ts";
import { downloadMedia, downloadName } from "../src/messaging/media/download.ts";

describe("downloadName", () => {
	it("keeps the name the sender gave", () => {
		expect(downloadName({ fileName: "hop-dong.pdf", kind: "document", mimeType: "application/pdf" }, 7, 3)).toBe("hop-dong.pdf");
	});

	it("names an unnamed photo after its chat and message", () => {
		expect(downloadName({ fileName: "", kind: "photo", mimeType: "image/jpeg" }, 7, 3)).toBe("anh-7-3.jpg");
	});

	it("does not give every picture pasted from the clipboard the same name", () => {
		expect(downloadName({ fileName: "image.png", kind: "photo", mimeType: "image/png" }, 235, 28)).toBe("anh-235-28.png");
		expect(downloadName({ fileName: "image.png", kind: "document", mimeType: "image/png" }, 235, 29)).toBe("file-235-29.png");
	});

	it("names a video or a file copied without a name after its message, keeping its extension", () => {
		expect(downloadName({ fileName: "video.mp4", kind: "video", mimeType: "video/mp4" }, 7, 4)).toBe("video-7-4.mp4");
		expect(downloadName({ fileName: "document.docx", kind: "document", mimeType: "application/vnd.openxmlformats" }, 7, 5)).toBe("file-7-5.docx");
	});

	it("does not give every photo copied from Zalo the same name", () => {
		const a = downloadName({ fileName: "photo.jpg", kind: "photo", mimeType: "image/jpeg" }, 7, 3);
		const b = downloadName({ fileName: "photo.jpg", kind: "photo", mimeType: "image/jpeg" }, 9, 3);
		expect(a).toBe("anh-7-3.jpg");
		expect(b).toBe("anh-9-3.jpg");
	});
});

describe("downloadMedia", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	/** Saves a file of message 7/4; returns the link clicked and which way the file was fetched. */
	async function save(file: Pick<MediaRef, "fileName" | "kind" | "mimeType" | "size">, several = false): Promise<{ download: string; href: string }> {
		vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:file", revokeObjectURL: () => undefined }));
		const clicked = { download: "", href: "" };
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
			clicked.download = this.download;
			clicked.href = this.href;
		});
		const source = {
			mediaFile: () => Promise.resolve({ status: "ok", blob: new Blob(["x"]), size: "original" }),
			mediaUrl: () => Promise.resolve({ url: "https://media.example.com/f", expiresAt: 0, size: "original" }),
		} as unknown as ChatSource;
		expect(await downloadMedia(source, 7, 4, { fileId: "f", ...file } as MediaRef, several)).toBe(true);
		return clicked;
	}

	it("saves a video copied without a name under a name of its own", async () => {
		expect(await save({ fileName: "video.mp4", kind: "video", mimeType: "video/mp4", size: 1000 })).toEqual({ download: "video-7-4.mp4", href: "blob:file" });
	});

	it("opens the link of a named file, and of one too large to hold in memory", async () => {
		const link = { download: "", href: "https://media.example.com/f" };
		expect(await save({ fileName: "hop-dong.pdf", kind: "document", mimeType: "application/pdf", size: 1000 })).toEqual(link);
		expect(await save({ fileName: "video.mp4", kind: "video", mimeType: "video/mp4", size: 51 << 20 })).toEqual(link);
	});

	it("saves each of several named files in place under its name, so the popup blocker does not stop all but the first", async () => {
		expect(await save({ fileName: "onedash.key", kind: "document", mimeType: "application/octet-stream", size: 1600 }, true)).toEqual({
			download: "onedash.key",
			href: "blob:file",
		});
		expect(await save({ fileName: "video.mp4", kind: "video", mimeType: "video/mp4", size: 51 << 20 }, true)).toEqual({
			download: "",
			href: "https://media.example.com/f",
		});
	});
});
