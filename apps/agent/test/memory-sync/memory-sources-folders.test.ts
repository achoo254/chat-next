// Which folders the AI kit enables a repository's plugin in: the clones
// Claude Code ran in (and the top folder of the clone holding them), and a
// workspace folder for the clones directly inside it.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { claudeRepoFolders, type GitRemote } from "../../src/memory-sync/memory-sources.ts";
import { claudeProject, tempDir } from "./memory-sync-fixture.ts";

function gitOf(remotes: Record<string, string>): GitRemote {
	return async (dir) => remotes[dir];
}

describe("the folders a repository's plugin is enabled in", () => {
	test("a workspace folder counts for each clone directly inside it, besides its own repository", async () => {
		const root = tempDir();
		const home = join(root, "home");
		const claudeHome = join(home, ".claude");
		const workspace = join(root, "work", "space");
		const app = join(workspace, "example-app");
		const tool = join(workspace, "example-tool");
		const hidden = join(workspace, ".cache-clone");
		const plain = join(workspace, "notes");
		const deep = join(workspace, "group", "nested-app");
		for (const d of [app, tool, hidden, deep]) mkdirSync(join(d, ".git"), { recursive: true });
		mkdirSync(plain, { recursive: true });
		claudeProject(claudeHome, "work-space", workspace);
		claudeProject(claudeHome, "work-space-app", app);
		const git = gitOf({
			[workspace]: "https://example.com/owner/space.git",
			[app]: "https://example.com/owner/example-app.git",
			[tool]: "git@example.com:owner/example-tool.git",
			[hidden]: "https://example.com/owner/hidden.git",
			[deep]: "https://example.com/owner/nested-app.git",
		});
		const folders = await claudeRepoFolders(claudeHome, home, git);
		expect(folders).toEqual(
			expect.arrayContaining([
				{ dir: workspace, repo: "example.com/owner/space" },
				{ dir: workspace, repo: "example.com/owner/example-app", workspace: true },
				{ dir: workspace, repo: "example.com/owner/example-tool", workspace: true },
				{ dir: app, repo: "example.com/owner/example-app" },
			]),
		);
		expect(folders).toHaveLength(4);
	});

	test("a folder inside a clone brings the clone's top folder too", async () => {
		const root = tempDir();
		const home = join(root, "home");
		const claudeHome = join(home, ".claude");
		const clone = join(root, "work", "example-app");
		const sub = join(clone, "apps", "agent");
		mkdirSync(join(clone, ".git"), { recursive: true });
		mkdirSync(sub, { recursive: true });
		claudeProject(claudeHome, "work-example-app-apps-agent", sub);
		const folders = await claudeRepoFolders(claudeHome, home, gitOf({ [sub]: "https://example.com/owner/example-app.git" }));
		expect(folders).toEqual([
			{ dir: sub, repo: "example.com/owner/example-app" },
			{ dir: clone, repo: "example.com/owner/example-app" },
		]);
	});

	test("a folder that is no clone gives nothing, nor do the clones inside it", async () => {
		const root = tempDir();
		const home = join(root, "home");
		const claudeHome = join(home, ".claude");
		const loose = join(root, "work", "loose");
		mkdirSync(join(loose, "inner", ".git"), { recursive: true });
		claudeProject(claudeHome, "work-loose", loose);
		const folders = await claudeRepoFolders(claudeHome, home, gitOf({ [join(loose, "inner")]: "https://example.com/owner/inner.git" }));
		expect(folders).toEqual([]);
	});
});
