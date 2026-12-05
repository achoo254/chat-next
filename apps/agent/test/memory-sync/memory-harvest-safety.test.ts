// The harvest's safety rules: a fact the server refuses keeps its file and the
// round goes on; idempotency keys change with what was read; nothing is moved
// or rewritten when it changed meanwhile; edited renderings give back only
// what is new, in the scope they were rendered with; Antigravity's items are
// never moved, only remembered as harvested.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { harvest, type HarvestDeps } from "../../src/memory-sync/harvester.ts";
import { SyncStopped } from "../../src/memory-sync/kb-memory-client.ts";
import { antigravityEntries, type ClaudeProject, claudeEntries, claudeProjects } from "../../src/memory-sync/memory-sources.ts";
import { renderMemoryFile, repoOfRemote } from "../../src/memory-sync/memory-text.ts";
import { GLOBAL_FILE } from "../../src/memory-sync/render.ts";
import { claudeProject, fakeKb, kbError, tempDir, topic } from "./memory-sync-fixture.ts";

const REPO = "github.com/owner/chat";
const MEMO = (name: string, description: string, body: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

async function repoProject(): Promise<{ project: ClaudeProject; mem: string; dataDir: string; home: string }> {
	const root = tempDir();
	const home = join(root, "home");
	const work = join(root, "work");
	mkdirSync(work, { recursive: true });
	claudeProject(join(home, ".claude"), "work", work);
	const [project] = await claudeProjects(join(home, ".claude"), home, async (dir: string) => (dir === work ? "git@github.com:owner/chat.git" : undefined));
	if (!project) throw new Error("no project");
	return { project, mem: project.memoryDir, dataDir: join(root, "data"), home };
}

const deps = (kb: ReturnType<typeof fakeKb>, dataDir: string, extra: Partial<HarvestDeps> = {}): HarvestDeps => ({ call: kb.call, dataDir, now: Date.now, log: () => undefined, ...extra });

describe("a fact the server refuses", () => {
	test("keeps its file and the round goes on (a full topic, a hidden one, a scope it will not take)", async () => {
		const s = await repoProject();
		writeFileSync(join(s.mem, "a-full.md"), MEMO("Full", "Đầy", "Một điều."));
		writeFileSync(join(s.mem, "b-hidden.md"), MEMO("Hidden", "Ẩn", "Hai điều."));
		writeFileSync(join(s.mem, "c-repo.md"), MEMO("Repo", "Repo", "Ba điều."));
		writeFileSync(join(s.mem, "d-ok.md"), MEMO("Ok", "Ổn", "Bốn điều."));
		const kb = fakeKb();
		kb.failOnce.remember = [
			kbError("kb_invalid", "the topic is full"),
			kbError("kb_topic_unavailable", "the topic is not available"),
			kbError("kb_invalid", "repo must be the clone's remote as host/owner/name"),
		];
		const result = await harvest(claudeEntries([s.project], []), [], deps(kb, s.dataDir));
		expect(result).toMatchObject({ refused: 3, moved: 1, sent: 1 });
		for (const kept of ["a-full.md", "b-hidden.md", "c-repo.md"]) expect(existsSync(join(s.mem, kept))).toBe(true);
		expect(existsSync(join(s.mem, "d-ok.md"))).toBe(false);
	});

	test("but a server that does not know the arguments stops the round", async () => {
		const s = await repoProject();
		writeFileSync(join(s.mem, "a.md"), MEMO("A", "A", "Một điều."));
		const kb = fakeKb();
		kb.fail.remember = 'validating "arguments": validating root: unexpected additional properties ["repo"]';
		await expect(harvest(claudeEntries([s.project], []), [], deps(kb, s.dataDir))).rejects.toEqual(new SyncStopped("old_server"));
	});
});

describe("the idempotency key of a fact", () => {
	test("changes with the topic's version and the source, so a fact removed then written again is written", async () => {
		const s = await repoProject();
		const opOf = async (version: number, file: string) => {
			writeFileSync(join(s.mem, file), MEMO("Deploy", "Deploy", "Deploy bằng script."));
			const kb = fakeKb([topic("t1", "Deploy", [], { repo: REPO, version })]);
			await harvest(claudeEntries([s.project], kb.topics), kb.topics, deps(kb, s.dataDir));
			return kb.of("remember")[0]?.op_id;
		};
		const first = await opOf(1, "deploy.md");
		expect(first).toMatch(/^sync:remember:/);
		expect(await opOf(2, "deploy.md")).not.toBe(first);
		expect(await opOf(1, "deploy-2.md")).not.toBe(first);
	});

	test("finds a topic's facts by its title as the server folds it", async () => {
		const s = await repoProject();
		writeFileSync(join(s.mem, "rules.md"), MEMO("x", "QUY UOC  commit", "Không dùng chore."));
		const kb = fakeKb([topic("t1", "Quy ước commit", ["- 2026-12-01: Không dùng chore."], { repo: REPO })]);
		const result = await harvest(claudeEntries([s.project], kb.topics), kb.topics, deps(kb, s.dataDir));
		expect(kb.of("remember")).toEqual([]);
		expect(result.moved).toBe(1);
	});
});

describe("a file that changed while it was harvested", () => {
	test("is not moved aside: the next round takes it", async () => {
		const s = await repoProject();
		const path = join(s.mem, "a.md");
		writeFileSync(path, MEMO("A", "A", "Một điều."));
		const kb = fakeKb();
		kb.before = (tool) => {
			if (tool === "remember") writeFileSync(path, MEMO("A", "A", "Một điều. Thêm một điều."));
		};
		const result = await harvest(claudeEntries([s.project], []), [], deps(kb, s.dataDir));
		expect(result.moved).toBe(0);
		expect(readFileSync(path, "utf8")).toContain("Thêm một điều.");
	});
});

describe("an edited rendering", () => {
	test("of a topic gone gives only the lines no topic holds, in the scope its mark records", async () => {
		const s = await repoProject();
		const general = renderMemoryFile("Chung", "x", { topicId: "gone1", version: 3 }, "- 2026-12-01: Điều cũ.");
		writeFileSync(join(s.mem, "kb-chung-gone1.md"), general.replace("Điều cũ.\n", "Điều cũ.\nĐiều mới không gạch.\n- Điều ở chủ đề khác.\n"));
		const scoped = renderMemoryFile("Máy", "x", { topicId: "gone2", version: 1, machine: "pc-1" }, "- 2026-12-01: Có GPU.");
		writeFileSync(join(s.mem, "kb-may-gone2.md"), scoped.replace("Có GPU.\n", "Có GPU.\n- Có 64 GB RAM.\n"));
		const other = topic("t9", "Khác", ["- 2026-12-01: Điều ở chủ đề khác."]);
		const kb = fakeKb([other]);
		await harvest(claudeEntries([s.project], kb.topics), kb.topics, deps(kb, s.dataDir));
		const sent = kb.of("remember");
		expect(sent).toHaveLength(2);
		expect(sent[0]).toMatchObject({ topic: "Chung", fact: "Điều mới không gạch." });
		expect(sent[0]).not.toHaveProperty("repo");
		expect(sent[1]).toMatchObject({ topic: "Máy", fact: "Có 64 GB RAM.", machine: "pc-1" });
		expect(sent[1]).not.toHaveProperty("repo");
	});

	test("with its name changed still goes to the topic of its mark", async () => {
		const s = await repoProject();
		const held = topic("abc12345", "Deploy chat", ["- 2026-12-01: Dùng script."], { repo: REPO });
		const text = renderMemoryFile("Deploy chat", "x", { topicId: held.id, version: 1, repo: REPO }, "- 2026-12-01: Dùng script.");
		writeFileSync(join(s.mem, "kb-deploy-abc12345.md"), text.replace('name: "Deploy chat"', 'name: "Tên khác"').replace("Dùng script.\n", "Dùng script.\n- Kiểm CI trước.\n"));
		const kb = fakeKb([held]);
		await harvest(claudeEntries([s.project], kb.topics), kb.topics, deps(kb, s.dataDir));
		expect(kb.of("remember")).toEqual([expect.objectContaining({ topic: "Deploy chat", fact: "Kiểm CI trước.", repo: REPO })]);
	});

	test("of every general topic gives its new lines to the topic of their section, the rest to «Ghi chú chung»", async () => {
		const s = await repoProject();
		const tools = topic("g1", "Công cụ", ["- 2026-12-01: Dùng pnpm."]);
		const body = "## Công cụ\n\n- 2026-12-01: Dùng pnpm.";
		const text = renderMemoryFile("Trí nhớ chung", "1 chủ đề", { topicId: "global", version: 1 }, body);
		writeFileSync(join(s.mem, GLOBAL_FILE), text.replace("Dùng pnpm.\n", "Dùng pnpm.\n- Không dùng npm.\n\n## Chủ đề mới\n\n- Một ý mới.\n"));
		const kb = fakeKb([tools]);
		const result = await harvest(claudeEntries([s.project], kb.topics), kb.topics, deps(kb, s.dataDir));
		expect(kb.of("remember").map((a) => [a.topic, a.fact, a.repo])).toEqual([
			["Công cụ", "Không dùng npm.", undefined],
			["Chủ đề mới", "Một ý mới.", undefined],
		]);
		expect(result.moved).toBe(1);
	});
});

describe("an entry with nothing to send", () => {
	test("sends its description when the body is empty, and is never moved when it has nothing at all", async () => {
		const s = await repoProject();
		writeFileSync(join(s.mem, "only-desc.md"), MEMO("Pref", "Thích câu trả lời ngắn", ""));
		writeFileSync(join(s.mem, "empty.md"), "---\nname: Empty\n---\n");
		const kb = fakeKb();
		const result = await harvest(claudeEntries([s.project], []), [], deps(kb, s.dataDir));
		expect(kb.of("remember")).toEqual([expect.objectContaining({ topic: "Thích câu trả lời ngắn", fact: "Thích câu trả lời ngắn" })]);
		expect(existsSync(join(s.mem, "empty.md"))).toBe(true);
		expect(result.moved).toBe(1);
	});
});

describe("Antigravity's knowledge items", () => {
	test("stay where they are and are not sent again until they change", async () => {
		const s = await repoProject();
		const item = join(s.home, ".gemini", "antigravity", "knowledge", "ki-1");
		mkdirSync(item, { recursive: true });
		writeFileSync(join(item, "metadata.json"), JSON.stringify({ title: "Giọng văn", summary: "Viết ngắn gọn." }));
		const seen = new Map<string, string>();
		const extra: Partial<HarvestDeps> = { markHarvested: (path, hash) => void seen.set(path, hash) };
		const isSeen = (path: string, hash: string) => seen.get(path) === hash;
		const kb = fakeKb();
		await harvest(await antigravityEntries(s.home, async () => undefined, isSeen), [], deps(kb, s.dataDir, extra));
		expect(kb.of("remember")).toHaveLength(1);
		expect(existsSync(item)).toBe(true);
		expect(await antigravityEntries(s.home, async () => undefined, isSeen)).toEqual([]);
		writeFileSync(join(item, "metadata.json"), JSON.stringify({ title: "Giọng văn", summary: "Viết ngắn gọn, không rào đón." }));
		expect(await antigravityEntries(s.home, async () => undefined, isSeen)).toHaveLength(1);
	});
});

describe("a repository id", () => {
	test("never holds a . or .. segment, so it is safe as a folder name", () => {
		expect(repoOfRemote("https://github.com/owner/../escape")).toBeUndefined();
		expect(repoOfRemote("git@github.com:owner/./x")).toBeUndefined();
		expect(repoOfRemote("ssh://git@github.com/./owner/x")).toBeUndefined();
	});
});
