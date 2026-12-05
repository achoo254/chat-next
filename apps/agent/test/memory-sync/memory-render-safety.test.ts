// The render's and the tidy-up's safety rules: line ends and other links of
// MEMORY.md kept, a broken block or a file inside a repository never written,
// one failing target not stopping the others, sensitive topics never on disk;
// the tidy-up bounded (evidence of the same scope, no widening, a budget of
// destructive changes a round and a day kept on disk), renewing its lease
// between questions, and stopping with the service.
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { changesOf } from "../../src/memory-sync/consolidate-changes.ts";
import { consolidate } from "../../src/memory-sync/consolidate.ts";
import { BLOCK_END, BLOCK_START, withBlock, withoutLinksTo, writeTextFile } from "../../src/memory-sync/memory-files.ts";
import { MemorySync, type MemorySyncDeps } from "../../src/memory-sync/memory-sync-service.ts";
import type { ClaudeProject } from "../../src/memory-sync/memory-sources.ts";
import { renderClaudeProject, renderOtherTools, topicsForMachine } from "../../src/memory-sync/render.ts";
import { fakeKb, tempDir, topic } from "./memory-sync-fixture.ts";

const REPO = "github.com/owner/chat";

function project(): ClaudeProject {
	const dir = tempDir();
	mkdirSync(join(dir, "memory"));
	return { dir, memoryDir: join(dir, "memory"), target: { kind: "repo", repo: REPO } };
}

describe("MEMORY.md", () => {
	test("loses only the lines whose every link is the harvested file, each line keeping its own line end", () => {
		const text = "a\r\n- [x](f.md) — x\nb\n- [x](f.md) and [y](other.md)\r\n- [z](./f.md#top)\r\nc";
		expect(withoutLinksTo(text, "f.md")).toBe("a\r\nb\n- [x](f.md) and [y](other.md)\r\nc");
	});

	test("with a mark missing, doubled or out of order is not rewritten", () => {
		for (const broken of [`${BLOCK_START}\nx`, `x\n${BLOCK_END}`, `${BLOCK_END}\n${BLOCK_START}`, `${BLOCK_START}\n${BLOCK_START}\n${BLOCK_END}`]) {
			expect(() => withBlock(broken, ["- a"]), broken).toThrow(expect.objectContaining({ code: "block_broken" }));
		}
		const p = project();
		writeFileSync(join(p.memoryDir, "MEMORY.md"), `${BLOCK_START}\n- cũ\n`);
		const out = renderClaudeProject(p, [topic("r1aaaaaa", "Deploy", ["- 2026-12-01: x"], { repo: REPO })]);
		expect(out.errors).toEqual(["block_broken"]);
		expect(readFileSync(join(p.memoryDir, "MEMORY.md"), "utf8")).toBe(`${BLOCK_START}\n- cũ\n`);
		expect(existsSync(join(p.memoryDir, "kb-deploy-r1aaaaaa.md"))).toBe(true);
	});

	test("changed while it is rewritten is computed again once, then left when it keeps changing", () => {
		const dir = tempDir();
		const path = join(dir, "MEMORY.md");
		writeFileSync(path, "v0\n");
		let n = 0;
		expect(writeTextFile(path, (old) => (n++ === 0 && writeFileSync(path, "v1\n"), `${old ?? ""}+`))).toBe("written");
		expect(readFileSync(path, "utf8")).toBe("v1\n+");
		expect(writeTextFile(path, (old) => (writeFileSync(path, `${old ?? ""}x`), "mine"))).toBe("skipped");
		expect(readFileSync(path, "utf8")).not.toBe("mine");
	});
});

describe("a render target", () => {
	test("inside a git repository is never written", () => {
		const repo = tempDir();
		mkdirSync(join(repo, ".git"));
		mkdirSync(join(repo, "sub"));
		expect(() => writeTextFile(join(repo, "sub", "x.md"), () => "x")).toThrow(expect.objectContaining({ code: "target_in_repo" }));
		expect(existsSync(join(repo, "sub", "x.md"))).toBe(false);
	});

	test.skipIf(process.platform === "win32")("is written through its link, keeping the file's mode", () => {
		const dir = tempDir();
		const real = join(dir, "real.md");
		writeFileSync(real, "old\n", { mode: 0o640 });
		symlinkSync(real, join(dir, "link.md"));
		expect(writeTextFile(join(dir, "link.md"), () => "new\n")).toBe("written");
		expect(readFileSync(real, "utf8")).toBe("new\n");
		expect(lstatSync(join(dir, "link.md")).isSymbolicLink()).toBe(true);
		expect(statSync(real).mode & 0o777).toBe(0o640);
	});

	test("that fails does not stop the others, and the log names only the error code", () => {
		const home = tempDir();
		mkdirSync(join(home, ".codex"));
		mkdirSync(join(home, ".gemini", "GEMINI.md"), { recursive: true });
		const out = renderOtherTools(join(home, "data"), home, [topic("g1", "Bí danh dự án Orion", ["- 2026-12-01: x"])]);
		expect(out.errors).toHaveLength(1);
		expect(out.errors[0]).toMatch(/^[A-Z_a-z]+$/);
		expect(readFileSync(join(home, ".codex", "AGENTS.md"), "utf8")).toContain(BLOCK_START);
	});

	test("never holds a sensitive topic", () => {
		const secret = topic("s1", "Sức khoẻ", ["- 2026-12-01: x"], { sensitive: true });
		expect(topicsForMachine([secret, topic("g1", "Công cụ", ["- 2026-12-01: y"])], "pc-1").map((t) => t.id)).toEqual(["g1"]);
	});
});

const T1 = topic("t1", "Công cụ", ["- 2026-12-01: Dùng pnpm.", "- 2026-12-02: Dùng pnpm."]);
const T2 = topic("t2", "Repo chat", ["- 2026-12-02: Dùng pnpm."], { repo: REPO });
const remove = (line: number, evidence: { topic_id: string; line: number; text: string }) => ({
	kind: "remove_line",
	topic_id: "t1",
	topic: "Công cụ",
	version: 1,
	lines: [line],
	before: [T1.lines[line - 1]?.text],
	reason: "Trùng",
	evidence: [{ ...evidence, version: 1 }],
});

describe("the tidy-up's changes", () => {
	test("rest on evidence of the same scope, and never widen a repository's or a machine's topic to everywhere", () => {
		const answer = JSON.stringify({
			changes: [
				remove(1, { topic_id: "t2", line: 1, text: "- 2026-12-02: Dùng pnpm." }),
				remove(1, { topic_id: "t1", line: 2, text: "- 2026-12-02: Dùng pnpm." }),
				{ kind: "set_scope", topic_id: "t2", topic: "Repo chat", version: 1, scope: {}, reason: "r" },
				{ kind: "set_scope", topic_id: "t2", topic: "Repo chat", version: 1, scope: { machine: "pc-1" }, reason: "r" },
			],
		});
		const { changes } = changesOf(answer, [T1, T2]);
		expect(changes.map((c) => [c.kind, c.evidence?.[0]?.topic_id ?? c.scope?.machine])).toEqual([
			["remove_line", "t1"],
			["set_scope", "pc-1"],
		]);
	});

	test("destroy at most the round's and the day's budget, and renew the lease between questions", async () => {
		const many = Array.from({ length: 50 }, (_, i) => topic(`d${i}`, `Chủ đề ${i}`, [`- 2026-12-01: ý ${i}`, `- 2026-12-02: ý ${i}`]));
		const answer = (prompt: string) =>
			JSON.stringify({
				changes: many
					.filter((t) => prompt.includes(`"id":"${t.id}"`))
					.map((t) => ({ kind: "remove_line", topic_id: t.id, topic: t.title, version: 1, lines: [1], before: [t.lines[0]?.text], reason: "r", evidence: [{ topic_id: t.id, version: 1, line: 2, text: t.lines[1]?.text }] })),
			});
		const kb = fakeKb();
		const r = await consolidate(many, async (p) => answer(p), kb.call, () => undefined, { budget: 20, renew: async () => true });
		expect(r.applied).toBe(20);
		expect(r.overLimit).toBe(30);
		const low = await consolidate(many, async (p) => answer(p), fakeKb().call, () => undefined, { budget: 5, renew: async () => true });
		expect(low.applied).toBe(5);
		let renewals = 0;
		const lost = await consolidate(many, async (p) => answer(p), fakeKb().call, () => undefined, { budget: 100, renew: async () => ++renewals < 1 });
		expect(lost).toMatchObject({ leaseLost: true, applied: 40 });
	});
});

describe("the sync service", () => {
	function service(dataDir: string, kb: ReturnType<typeof fakeKb>, extra: Partial<MemorySyncDeps> = {}) {
		const home = tempDir();
		return new MemorySync({
			enabled: () => true,
			consolidateOn: () => true,
			machine: () => "pc-1",
			account: () => "u",
			call: kb.call,
			ai: async () => ({ ask: async () => JSON.stringify({ changes: [] }) }),
			dataDir,
			claudeHome: join(home, ".claude"),
			home,
			git: async () => undefined,
			pollMs: 0,
			log: () => undefined,
			...extra,
		});
	}

	test("keeps when it last tidied and the day's budget on disk", async () => {
		const dataDir = tempDir();
		const kb = fakeKb([T1]);
		kb.lease = true;
		await service(dataDir, kb).tick();
		const leases = () => kb.of("memory_sync_report").filter((r) => r.want_lease === true).length;
		expect(leases()).toBe(1);
		await service(dataDir, kb).tick();
		expect(leases()).toBe(1);
		const state = JSON.parse(readFileSync(join(dataDir, "memory-sync", "state.json"), "utf8")) as Record<string, unknown>;
		expect(state.lastTidy).toEqual(expect.any(Number));
	});

	test("stops: waits for the round and aborts the AI's question", async () => {
		const kb = fakeKb([T1]);
		kb.lease = true;
		let aborted = false;
		let started: () => void = () => undefined;
		const asking = new Promise<void>((resolve) => (started = resolve));
		const sync = service(tempDir(), kb, {
			ai: async () => ({
				ask: (_prompt, signal) =>
					new Promise<string>((_resolve, reject) => {
						started();
						signal?.addEventListener("abort", () => {
							aborted = true;
							reject(new Error("aborted"));
						});
					}),
			}),
		});
		const round = sync.tick();
		await asking;
		await sync.stop();
		expect(aborted).toBe(true);
		await round;
	});
});
