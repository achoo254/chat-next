// The memory sync's harvest: which Claude projects are synced (by the git
// remote of the folder their transcripts record), what is sent to the memory
// and how, what stays on the machine, and what happens to a file once sent.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { harvest, harvestFolder } from "../../src/memory-sync/harvester.ts";
import { SyncStopped } from "../../src/memory-sync/kb-memory-client.ts";
import { antigravityEntries, claudeEntries, claudeProjects, codexEntries, type GitRemote } from "../../src/memory-sync/memory-sources.ts";
import { renderMemoryFile } from "../../src/memory-sync/memory-text.ts";
import { claudeProject, fakeKb, tempDir, topic } from "./memory-sync-fixture.ts";

/** A git that knows the remotes of a few folders. */
function gitOf(remotes: Record<string, string>): GitRemote {
	return async (dir) => remotes[dir];
}

function setup() {
	const root = tempDir();
	const home = join(root, "home");
	const claudeHome = join(home, ".claude");
	const repoDir = join(root, "work", "chat");
	const plainDir = join(root, "work", "scratch");
	const localDir = join(root, "work", "local");
	mkdirSync(repoDir, { recursive: true });
	const repoProject = claudeProject(claudeHome, "work-chat", repoDir);
	const homeProject = claudeProject(claudeHome, "home", home);
	claudeProject(claudeHome, "work-scratch", plainDir);
	claudeProject(claudeHome, "work-local", localDir);
	const git = gitOf({ [repoDir]: "git@github.com:Owner/Chat.git", [localDir]: "C:\\repos\\local" });
	return { root, home, claudeHome, repoDir, repoProject, homeProject, git, dataDir: join(root, "data") };
}

const MEMO = (name: string, description: string, body: string) => `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: feedback\n---\n\n${body}\n`;

describe("the Claude projects synced", () => {
	test("are those of a clone with a usable remote (its repository) and the home folder (general); the rest are left", async () => {
		const s = setup();
		const projects = await claudeProjects(s.claudeHome, s.home, s.git);
		expect(projects.map((p) => [p.dir, p.target])).toEqual([
			[s.homeProject, { kind: "global" }],
			[s.repoProject, { kind: "repo", repo: "github.com/owner/chat" }],
		]);
	});
});

describe("the harvest", () => {
	test("sends each memory file with its repository and moves it aside, dropping only its own line from MEMORY.md", async () => {
		const s = setup();
		const mem = join(s.repoProject, "memory");
		writeFileSync(join(mem, "commit-rules.md"), MEMO("Commit rules", "Quy ước commit", "Dùng feat/fix.\nKhông dùng chore."));
		writeFileSync(join(mem, "MEMORY.md"), "# Index\r\n- [Commit rules](commit-rules.md) — quy ước\r\n- [Other](other.md) — khác\r\nghi chú tay\r\n");
		writeFileSync(join(s.homeProject, "memory", "pc.md"), MEMO("PC", "", "Làm việc trên PC Windows."));
		const kb = fakeKb();
		const projects = await claudeProjects(s.claudeHome, s.home, s.git);
		const result = await harvest(claudeEntries(projects, []), [], { call: kb.call, dataDir: s.dataDir, now: () => Date.UTC(2026, 11, 5, 18), log: () => undefined });

		expect(result).toMatchObject({ sent: 2, moved: 2 });
		const sent = kb.of("remember");
		expect(sent).toContainEqual(expect.objectContaining({ topic: "Quy ước commit", fact: "Dùng feat/fix. Không dùng chore.", repo: "github.com/owner/chat", lang: "vi" }));
		const general = sent.find((a) => a.topic === "PC");
		expect(general).toMatchObject({ fact: "Làm việc trên PC Windows." });
		expect(general).not.toHaveProperty("repo");
		expect(String(sent[0]?.op_id)).toMatch(/^sync:remember:/);

		expect(existsSync(join(mem, "commit-rules.md"))).toBe(false);
		// 19:00 in Saigon is already the next day there.
		expect(readdirSync(join(harvestFolder(s.dataDir), "github.com--owner--chat"))).toEqual(["2026-12-06-commit-rules.md"]);
		expect(readdirSync(join(harvestFolder(s.dataDir), "global"))).toEqual(["2026-12-06-pc.md"]);
		expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("# Index\r\n- [Other](other.md) — khác\r\nghi chú tay\r\n");
	});

	test("sends a fact of every repository only when the machine-wide review shares it; a repository's fact is never reviewed", async () => {
		const s = setup();
		const mem = join(s.repoProject, "memory");
		writeFileSync(join(mem, "commit-rules.md"), MEMO("Commit rules", "Quy ước commit", "Dùng feat/fix."));
		writeFileSync(join(s.homeProject, "memory", "pc.md"), MEMO("PC", "", "Làm việc trên PC Windows."));
		const kb = fakeKb();
		const projects = await claudeProjects(s.claudeHome, s.home, s.git);
		const reviewed: string[] = [];
		const run = (decision: "duplicate" | "unavailable") =>
			harvest(claudeEntries(projects, []), [], {
				call: kb.call,
				dataDir: s.dataDir,
				now: () => Date.UTC(2026, 11, 5, 18),
				log: () => undefined,
				reviewGeneral: async (item) => {
					reviewed.push(item.title);
					return decision;
				},
			});

		// No review possible yet: the general file waits where it is; the repository's goes.
		expect(await run("unavailable")).toMatchObject({ sent: 1, keptByReview: 0 });
		expect(existsSync(join(s.homeProject, "memory", "pc.md"))).toBe(true);
		// Kept from the memory by the review: not sent, but its file is put aside like a sent one.
		expect(await run("duplicate")).toMatchObject({ sent: 0, keptByReview: 1, moved: 1 });
		expect(kb.of("remember").map((a) => a.topic)).toEqual(["Quy ước commit"]);
		expect(readdirSync(join(harvestFolder(s.dataDir), "global"))).toEqual(["2026-12-06-pc.md"]);
		expect(reviewed).toEqual(["PC", "PC"]);
	});

	test("keeps incident records and credentials on the machine, and sends nothing twice", async () => {
		const s = setup();
		const mem = join(s.repoProject, "memory");
		writeFileSync(join(mem, "incident.md"), MEMO("Sự cố", "Điều tra", "Điều tra sự cố đăng nhập lạ."));
		writeFileSync(join(mem, "ip.md"), MEMO("Chặn", "Chặn IP", "Đã chặn 203.0.113.9 vì tấn công dò mật khẩu."));
		writeFileSync(join(mem, "key.md"), MEMO("Key", "Khoá", `token ${"gh" + "p_"}${"b".repeat(36)}`)); // secret-approved: fake fixture
		writeFileSync(join(mem, "known.md"), MEMO("Deploy", "Deploy", "Deploy bằng tools/deploy-prod.sh."));
		const kb = fakeKb([topic("t1", "Deploy", ["- 2026-12-01: Deploy bằng tools/deploy-prod.sh."], { repo: "github.com/owner/chat" })]);
		const projects = await claudeProjects(s.claudeHome, s.home, s.git);
		const result = await harvest(claudeEntries(projects, kb.topics), kb.topics, { call: kb.call, dataDir: s.dataDir, now: Date.now, log: () => undefined });
		expect(result).toMatchObject({ sent: 0, moved: 1, skippedIncident: 2, skippedSecret: 1 });
		expect(kb.of("remember")).toEqual([]);
		for (const kept of ["incident.md", "ip.md", "key.md"]) expect(existsSync(join(mem, kept))).toBe(true);
	});

	test("leaves a file tunelo rendered alone until someone edits it, then sends only the lines the topic lacks", async () => {
		const s = setup();
		const mem = join(s.repoProject, "memory");
		const held = topic("abc12345", "Máy tính", ["- 2026-12-01: PC Windows."], { machine: "pc-1" });
		const rendered = renderMemoryFile("Máy tính", "PC Windows.", { topicId: held.id, version: 1, machine: "pc-1" }, "- 2026-12-01: PC Windows.");
		writeFileSync(join(mem, "kb-may-tinh-abc12345.md"), rendered);
		const projects = await claudeProjects(s.claudeHome, s.home, s.git);
		expect(claudeEntries(projects, [held])).toEqual([]);

		writeFileSync(join(mem, "kb-may-tinh-abc12345.md"), rendered.replace("PC Windows.\n", "PC Windows.\n- Có thêm Mac mini.\n"));
		const kb = fakeKb([held]);
		const result = await harvest(claudeEntries(projects, kb.topics), kb.topics, { call: kb.call, dataDir: s.dataDir, now: Date.now, log: () => undefined });
		expect(result.sent).toBe(1);
		expect(kb.of("remember")).toEqual([expect.objectContaining({ topic: "Máy tính", fact: "Có thêm Mac mini.", machine: "pc-1" })]);
		expect(kb.of("remember")[0]).not.toHaveProperty("repo");
	});

	test("stops the round on a paused memory or a server that does not know the repository", async () => {
		const s = setup();
		writeFileSync(join(s.repoProject, "memory", "a.md"), MEMO("A", "A", "Một điều."));
		const projects = await claudeProjects(s.claudeHome, s.home, s.git);
		const entries = claudeEntries(projects, []);
		const deps = (kb: ReturnType<typeof fakeKb>) => ({ call: kb.call, dataDir: s.dataDir, now: Date.now, log: () => undefined });
		const paused = fakeKb();
		paused.fail.remember = "kb_memory_paused: the user paused their memory";
		await expect(harvest(entries, [], deps(paused))).rejects.toEqual(new SyncStopped("memory_paused"));
		const old = fakeKb();
		old.fail.remember = 'invalid params: validating root: unexpected additional properties ["repo"]';
		await expect(harvest(entries, [], deps(old))).rejects.toEqual(new SyncStopped("old_server"));
		expect(existsSync(join(s.repoProject, "memory", "a.md"))).toBe(true);
	});
});

describe("Codex and Antigravity entries", () => {
	test("are of the repository their folder lies in when they name one, else general; missing folders are skipped", async () => {
		const s = setup();
		expect(await codexEntries(s.home, s.git)).toEqual([]);
		expect(await antigravityEntries(s.home, s.git, () => false)).toEqual([]);
		mkdirSync(join(s.home, ".codex", "memories"), { recursive: true });
		writeFileSync(join(s.home, ".codex", "memories", "a.md"), `---\ncwd: ${JSON.stringify(s.repoDir)}\n---\nChạy pnpm test.`);
		writeFileSync(join(s.home, ".codex", "memories", "b.md"), "Thích câu trả lời ngắn.");
		const item = join(s.home, ".gemini", "antigravity", "knowledge", "ki-1");
		mkdirSync(join(item, "artifacts"), { recursive: true });
		writeFileSync(join(item, "metadata.json"), JSON.stringify({ title: "Build", summary: "Cách build", references: [{ uri: pathToFileURL(s.repoDir).href }, { path: join(item, "artifacts", "x.md") }] }));
		writeFileSync(join(item, "artifacts", "x.md"), "# Build\nBuild bằng pnpm build.");
		const other = join(s.home, ".gemini", "antigravity-ide", "knowledge", "ki-2");
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, "metadata.json"), JSON.stringify({ title: "Giọng văn", summary: "Viết ngắn gọn." }));

		const codex = await codexEntries(s.home, s.git);
		expect(codex.map((e) => [e.backupName, e.parts[0]?.repo])).toEqual([
			["codex-a.md", "github.com/owner/chat"],
			["codex-b.md", ""],
		]);
		const agy = await antigravityEntries(s.home, s.git, () => false);
		expect(agy.map((e) => [e.parts[0]?.topic, e.parts[0]?.repo, e.parts[0]?.facts])).toEqual([
			["Build", "github.com/owner/chat", ["Build. Build bằng pnpm build."]],
			["Giọng văn", "", ["Viết ngắn gọn."]],
		]);
	});
});
