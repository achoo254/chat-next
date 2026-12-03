import { describe, expect, it } from "vitest";
import { pastedFiles, pathInput } from "../../src/terminal/terminal-image.ts";

describe("an image's saved path, typed into the terminal", () => {
	it("goes as a bracketed paste when the program asked for one, then a space", () => {
		expect(pathInput("/Users/a/p/.tunelo-attachments/2026-11-12/shot.png", true)).toBe("\x1b[200~/Users/a/p/.tunelo-attachments/2026-11-12/shot.png\x1b[201~ ");
		expect(pathInput("/home/a/x.png", false)).toBe("/home/a/x.png ");
	});

	it("escapes what a shell or Claude Code would split on, and quotes a Windows path", () => {
		expect(pathInput("/Users/a/ảnh chụp (2).png", false)).toBe("/Users/a/ảnh\\ chụp\\ \\(2\\).png ");
		expect(pathInput("C:\\Users\\a\\shot 1.png", false)).toBe('"C:\\Users\\a\\shot 1.png" ');
	});
});

describe("files on a paste into the terminal", () => {
	const png = new File(["x"], "shot.png", { type: "image/png" });
	const clip = (text: string, files: File[]) => ({ files: files as unknown as FileList, getData: () => text });

	it("are taken when the paste is the files alone", () => {
		expect(pastedFiles(clip("", [png]))).toEqual([png]);
	});

	it("are left alone when the copy also carries text, or carries no file", () => {
		expect(pastedFiles(clip("cell", [png]))).toEqual([]);
		expect(pastedFiles(clip("hello", []))).toEqual([]);
		expect(pastedFiles(null)).toEqual([]);
	});
});
