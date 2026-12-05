// The memory sync's render: Claude Code's kb-*.md files and the block of
// MEMORY.md (everything else kept), tunelo's old files removed and nobody
// else's, topics of other machines left out, the 200-line bound of MEMORY.md,
// and the files and blocks for Codex and Antigravity outside any repository.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { BLOCK_END, BLOCK_START } from "../../src/memory-sync/memory-files.ts";
import type { ClaudeProject } from "../../src/memory-sync/memory-sources.ts";
import { GLOBAL_FILE, renderClaudeProject, renderFolder, renderOtherTools, topicFileName, topicsForMachine } from "../../src/memory-sync/render.ts";
import { tempDir, topic } from "./memory-sync-fixture.ts";

const REPO = "github.com/owner/chat";

function project(): ClaudeProject {
	const dir = tempDir();
	const memoryDir = join(dir, "memory");
	mkdirSync(memoryDir, { recursive: true });
	return { dir, memoryDir, target: { kind: "repo", repo: REPO } };
}

const GENERAL = topic("g1aaaaaa", "Quy ước commit", ["- 2026-12-01: Không dùng chore."]);
const OWN_REPO = topic("r1bbbbbb", "Deploy chat", ["- 2026-12-02: Deploy bằng tools/deploy-prod.sh."], { repo: REPO });
const THIS_MACHINE = topic("m1dddddd", "Máy này", ["- 2026-12-03: Có GPU."], { machine: "pc-1" });
const TOPICS = [
	GENERAL,
	OWN_REPO,
	topic("o1cccccc", "Repo khác", ["- 2026-12-02: Không liên quan."], { repo: "github.com/owner/other" }),
	THIS_MACHINE,
	topic("m2eeeeee", "Máy khác", ["- 2026-12-03: Là Mac."], { machine: "mac-1" }),
	topic("c1ffffff", "Một chat", ["- 2026-12-03: Riêng một chat."], { chatId: 7 }),
];

describe("Claude's memory of a project", () => {
	test("gets a file per topic of its repository, this machine and everywhere, and one block line each, the rest of MEMORY.md kept", () => {
		const p = project();
		writeFileSync(join(p.memoryDir, "MEMORY.md"), `# Ghi chú\r\n- [Của tôi](mine.md) — tay\r\n\r\n${BLOCK_START}\r\n- cũ\r\n${BLOCK_END}\r\nCuối tệp\r\n`);
		writeFileSync(join(p.memoryDir, "mine.md"), "của người dùng");
		const mine = topicsForMachine(TOPICS, "pc-1");
		expect(mine.map((t) => t.id)).toEqual(["g1aaaaaa", "r1bbbbbb", "o1cccccc", "m1dddddd"]);
		const { written, errors } = renderClaudeProject(p, mine);
		expect(errors).toEqual([]);
		expect([...written].sort()).toEqual(["g1aaaaaa", "m1dddddd", "r1bbbbbb"]);
		const files = readdirSync(p.memoryDir).filter((n) => n.startsWith("kb-")).sort();
		expect(files).toEqual([topicFileName(OWN_REPO), topicFileName(THIS_MACHINE), topicFileName(GENERAL)].sort());
		const deploy = readFileSync(join(p.memoryDir, topicFileName(OWN_REPO)), "utf8");
		expect(deploy).toContain('name: "Deploy chat"');
		expect(deploy).toContain("  type: reference");
		expect(deploy).toMatch(/kb-sync: r1bbbbbb@1 [0-9a-f]{16}/);
		expect(deploy).toContain("- 2026-12-02: Deploy bằng tools/deploy-prod.sh.");
		const index = readFileSync(join(p.memoryDir, "MEMORY.md"), "utf8");
		expect(index.startsWith("# Ghi chú\r\n- [Của tôi](mine.md) — tay\r\n\r\n<!-- tunelo:kb-memory:start -->\r\n")).toBe(true);
		expect(index).toContain(`- [Deploy chat](${topicFileName(OWN_REPO)}) — Deploy bằng tools/deploy-prod.sh.\r\n`);
		expect(index).not.toContain("- cũ");
		expect(index.endsWith(`${BLOCK_END}\r\nCuối tệp\r\n`)).toBe(true);
		expect(readFileSync(join(p.memoryDir, "mine.md"), "utf8")).toBe("của người dùng");
	});

	test("loses tunelo's files of topics gone, but keeps a file someone edited or wrote under such a name", () => {
		const p = project();
		renderClaudeProject(p, topicsForMachine(TOPICS, "pc-1"));
		const editedName = topicFileName(THIS_MACHINE);
		writeFileSync(join(p.memoryDir, editedName), `${readFileSync(join(p.memoryDir, editedName), "utf8")}- thêm tay\n`);
		writeFileSync(join(p.memoryDir, "kb-cua-nguoi-dung.md"), "không có dấu của tunelo");
		renderClaudeProject(p, [OWN_REPO]);
		expect(readdirSync(p.memoryDir).filter((n) => n.startsWith("kb-")).sort()).toEqual([editedName, "kb-cua-nguoi-dung.md", topicFileName(OWN_REPO)].sort());
		renderClaudeProject(p, []);
		const index = readFileSync(join(p.memoryDir, "MEMORY.md"), "utf8");
		expect(index).not.toContain(BLOCK_START);
	});

	test("keeps MEMORY.md under 200 lines: the general topics go into kb-global.md behind one line", () => {
		const p = project();
		writeFileSync(join(p.memoryDir, "MEMORY.md"), Array.from({ length: 150 }, (_, i) => `- dòng ${i}`).join("\n"));
		const general = Array.from({ length: 60 }, (_, i) => topic(`g${String(i).padStart(7, "0")}`, `Chung ${i}`, [`- 2026-12-01: điều ${i}`]));
		const scoped = Array.from({ length: 5 }, (_, i) => topic(`r${String(i).padStart(7, "0")}`, `Repo ${i}`, [`- 2026-12-01: việc ${i}`], { repo: REPO }));
		renderClaudeProject(p, [...general, ...scoped]);
		const index = readFileSync(join(p.memoryDir, "MEMORY.md"), "utf8");
		expect(index.split("\n").length).toBeLessThanOrEqual(200);
		expect(index).toContain(`- [Trí nhớ chung](${GLOBAL_FILE}) — 60 chủ đề trí nhớ chung`);
		expect(index).toContain("Repo 4");
		expect(index).not.toContain("Chung 3");
		const global = readFileSync(join(p.memoryDir, GLOBAL_FILE), "utf8");
		expect(global).toContain("## Chung 59");
		expect(readdirSync(p.memoryDir).filter((n) => n.startsWith("kb-chung"))).toEqual([]);
	});

	test("keeps MEMORY.md under the size Claude loads: long lines are counted past the room, their files kept", () => {
		const p = project();
		const long = "rất dài ".repeat(40);
		const general = Array.from({ length: 30 }, (_, i) => topic(`g${String(i).padStart(7, "0")}`, `Chung ${i} ${long}`, [`- 2026-12-01: ${long}${i}`]));
		const scoped = Array.from({ length: 150 }, (_, i) => topic(`r${String(i).padStart(7, "0")}`, `Repo ${i} ${long}`.slice(0, 110), [`- 2026-12-01: ${long}${i}`], { repo: REPO }));
		renderClaudeProject(p, [...general, ...scoped]);
		const index = readFileSync(join(p.memoryDir, "MEMORY.md"), "utf8");
		expect(Buffer.byteLength(index, "utf8")).toBeLessThanOrEqual(20_500);
		expect(index.split("\n").length).toBeLessThanOrEqual(200);
		expect(index).toContain(`(${GLOBAL_FILE})`);
		expect(index).toMatch(/- … còn \d+ chủ đề trong các tệp kb-\*\.md của thư mục này/);
		expect(readdirSync(p.memoryDir).filter((n) => n.startsWith("kb-repo")).length).toBe(150);
	});
});

describe("Codex and Antigravity", () => {
	test("read files in tunelo's data folder, named in a block of their own instructions file, only when the tool is on the machine", () => {
		const home = tempDir();
		const dataDir = join(home, "data");
		const mine = topicsForMachine(TOPICS, "pc-1");
		expect(renderOtherTools(dataDir, home, mine).written.size).toBe(0);
		expect(existsSync(renderFolder(dataDir))).toBe(false);

		mkdirSync(join(home, ".gemini"));
		writeFileSync(join(home, ".gemini", "GEMINI.md"), "Quy tắc của tôi\n");
		const { written } = renderOtherTools(dataDir, home, mine);
		expect(written.size).toBe(4);
		expect(readdirSync(renderFolder(dataDir)).sort()).toEqual(["github.com--owner--chat.md", "github.com--owner--other.md", "global.md"]);
		expect(readFileSync(join(renderFolder(dataDir), "global.md"), "utf8")).toContain("## Máy này");
		const gemini = readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8");
		expect(gemini.startsWith("Quy tắc của tôi\n\n<!-- tunelo:kb-memory:start -->")).toBe(true);
		expect(gemini).toContain(`\`${REPO}\`: ${join(renderFolder(dataDir), "github.com--owner--chat.md")}`);
		expect(existsSync(join(home, ".codex", "AGENTS.md"))).toBe(false);

		renderOtherTools(dataDir, home, [GENERAL]);
		expect(readdirSync(renderFolder(dataDir))).toEqual(["global.md"]);
		expect(readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8")).not.toContain("github.com/owner/chat");
	});
});
