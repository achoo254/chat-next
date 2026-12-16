// «Bộ AI»: two versions' files side by side (added, removed, changed, the
// changed lines with a few around them), and a machine's report against the
// owner's plugins (missing, off, another version than the latest).
import { describe, expect, it } from "vitest";
import { changeCounts, entryLines, fileEntries, firstShown, foldedRows } from "../../src/kb/kb-ai-kit-files.ts";
import { machineView } from "../../src/kb/kb-ai-kit-machines.ts";
import type { KbAiKitFile, KbAiKitPlugin } from "../../src/kb/kb-api.ts";
import { diffLines } from "../../src/kb/kb-diff.ts";

function file(path: string, text: string, fields: Partial<KbAiKitFile> = {}): KbAiKitFile {
	return { path, executable: false, size: text.length, binary: false, text, ...fields };
}

describe("the files of two versions", () => {
	const before = [file("a.md", "one\ntwo\n"), file("gone.sh", "echo"), file("same.txt", "x"), file("font.bin", "", { binary: true, size: 4 })];
	const after = [file("a.md", "one\nthree\n"), file("new.md", "hi"), file("same.txt", "x"), file("font.bin", "", { binary: true, size: 5 })];

	it("says what happened to each file, by path", () => {
		const entries = fileEntries(before, after);
		expect(entries.map((e) => [e.path, e.change])).toEqual([
			["a.md", "changed"],
			["font.bin", "changed"],
			["gone.sh", "removed"],
			["new.md", "added"],
			["same.txt", "same"],
		]);
		expect(changeCounts(entries)).toEqual({ added: 1, removed: 1, changed: 2, same: 1 });
		expect(firstShown(entries)).toBe("a.md");
	});

	it("treats every file as unchanged with nothing to compare with", () => {
		const entries = fileEntries(null, after);
		expect(entries.every((e) => e.change === "same")).toBe(true);
		expect(firstShown(entries)).toBe("a.md");
	});

	it("gives a text file's lines and a binary file none", () => {
		const [changed, binary, removed] = fileEntries(before, after);
		if (changed === undefined || binary === undefined || removed === undefined) throw new Error("three entries expected");
		expect(entryLines(changed)).toEqual([
			{ op: "same", text: "one" },
			{ op: "removed", text: "two" },
			{ op: "added", text: "three" },
		]);
		expect(entryLines(binary)).toEqual([]);
		expect(entryLines(removed)).toEqual([{ op: "removed", text: "echo" }]);
	});

	it("folds long runs of unchanged lines", () => {
		const old = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
		const lines = diffLines(old, old.replace("line 10", "line ten"));
		const rows = foldedRows(lines, 2);
		expect(rows[0]).toEqual({ kind: "gap", count: 8 });
		expect(rows.filter((r) => r.kind === "line").map((r) => (r.kind === "line" ? `${r.op} ${r.text}` : ""))).toEqual([
			"same line 8",
			"same line 9",
			"removed line 10",
			"added line ten",
			"same line 11",
			"same line 12",
		]);
		expect(rows[rows.length - 1]).toEqual({ kind: "gap", count: 7 });
	});
});

describe("a machine's report", () => {
	const plugin = (name: string, latestVersion: string): KbAiKitPlugin => ({
		name,
		scope: "global",
		repo: "",
		description: "",
		latestVersion,
		latestStatus: "published",
		pending: 0,
		deleted: false,
		updatedAt: 1,
	});
	const owned = [plugin("demo-a", "1.0.1"), plugin("demo-b", "1.0.0"), plugin("demo-c", "2.0.0"), plugin("demo-d", "1.0.0")];

	it("marks each plugin missing, off, behind or up to date, and keeps the failures", () => {
		const view = machineView(
			{
				machine: "machine-1",
				reportedAt: 50,
				publisher: true,
				report: {
					tunelo: "9.9.9",
					marketplace: { name: "demo-market" },
					plugins: [
						{ name: "demo-a", version: "1.0.0", installed: true, enabled: true },
						{ name: "demo-b", version: "1.0.0", installed: true, enabled: false },
						{ name: "demo-c", version: "2.0.0", installed: true, enabled: true },
						{ name: "demo-d", installed: false },
						"odd",
					],
					third_party: [{ name: "lsp", marketplace: "official", version: "1.0.0" }],
					agentkit: { skills: 12 },
					errors: { publish: "push_failed", install: [{ code: "settings_not_ignored", plugin: "demo-a" }, { nope: 1 }] },
				},
			},
			owned,
		);
		expect(view.plugins.get("demo-a")).toEqual({ state: "behind", version: "1.0.0" });
		expect(view.plugins.get("demo-b")).toEqual({ state: "off", version: "1.0.0" });
		expect(view.plugins.get("demo-c")).toEqual({ state: "ok", version: "2.0.0" });
		expect(view.plugins.get("demo-d")).toEqual({ state: "missing", version: "" });
		expect(view.errors).toEqual([
			{ stage: "publish", code: "push_failed", plugin: "" },
			{ stage: "install", code: "settings_not_ignored", plugin: "demo-a" },
		]);
		expect([view.tunelo, view.marketplace, view.agentKitSkills, view.thirdParty.length, view.truncated]).toEqual(["9.9.9", "demo-market", 12, 1, false]);
	});

	it("reads a report that is not an object as empty", () => {
		const view = machineView({ machine: "machine-2", reportedAt: 1, publisher: false, report: null }, owned);
		expect(view.plugins.size).toBe(0);
		expect(view.errors).toEqual([]);
		expect(view.marketplace).toBe("");
	});
});
