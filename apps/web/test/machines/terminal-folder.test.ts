import { ErrorCode, ErrorReason } from "@achoo254/chat-proto/remote/remote";
import { describe, expect, it } from "vitest";
import { droppedFolders } from "../../src/machines/attachment-tray.tsx";
import { RemoteError } from "../../src/machines/link/machine-link.ts";
import { FolderUnsupported, folderEntryNames, locateOnMachine } from "../../src/terminal/terminal-folder.ts";

type Request = Parameters<typeof locateOnMachine>[0]["request"];

describe("a folder dropped onto the terminal", () => {
	it("is told apart from the files of the drop", () => {
		const folder = { isDirectory: true, name: "QT Tuyen dung" };
		const file = { isDirectory: false, name: "a.zip" };
		const items = [
			{ kind: "file", webkitGetAsEntry: () => folder },
			{ kind: "file", webkitGetAsEntry: () => file },
			{ kind: "string", webkitGetAsEntry: () => null },
		] as unknown as DataTransferItemList;
		expect(droppedFolders(items)).toEqual([folder]);
		expect(droppedFolders(null)).toEqual([]);
	});

	it("sends the names of its first entries, at most the limit", async () => {
		const entries = ["a", "b", "c"].map((name) => ({ name }));
		const folder = { createReader: () => ({ readEntries: (ok: (e: typeof entries) => void) => ok(entries) }) } as unknown as FileSystemDirectoryEntry;
		expect(await folderEntryNames(folder, 2)).toEqual(["a", "b"]);
	});

	it("gets its path from the machine, or nothing when the machine found none", async () => {
		const sent: unknown[] = [];
		const link = (path: string) => ({
			request: ((body: unknown) => {
				sent.push(body);
				return Promise.resolve({ body: { case: "folderLocated", value: { path } } });
			}) as unknown as Request,
		});
		expect(await locateOnMachine(link("/Users/a/Downloads/QT"), "QT", ["x.doc"])).toBe("/Users/a/Downloads/QT");
		expect(sent[0]).toEqual({ case: "folderLocate", value: { name: "QT", entries: ["x.doc"] } });
		expect(await locateOnMachine(link(""), "QT", [])).toBe("");
	});

	it("asks for a tunelo update when the machine does not know the request", async () => {
		const link = {
			request: (() => Promise.reject(new RemoteError(ErrorCode.INVALID, "unknown request", ErrorReason.UNSUPPORTED_REQUEST, "", ""))) as unknown as Request,
		};
		await expect(locateOnMachine(link, "QT", [])).rejects.toBeInstanceOf(FolderUnsupported);
	});
});
