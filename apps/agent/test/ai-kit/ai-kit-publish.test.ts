// Publishing the AI kit into a marketplace repository, against a temporary
// bare remote: the tree is rebuilt from the server's claim, only plugins/ and
// the marketplace file change, a deleted plugin's folder goes, a push turned
// away is tried once more, and the versions are marked published in the
// commit that holds them.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { describe, expect, test } from "vitest";
import { commitMessage, type KitGit, type KitPublishDeps, marketplaceClone, publishApproved } from "../../src/ai-kit/ai-kit-publish.ts";
import type { KitTool } from "../../src/ai-kit/kit-client.ts";
import { runProgram } from "../../src/ai-kit/kit-run.ts";

const MARKETPLACE = "example-owner/example-market";
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "Kit Test", GIT_AUTHOR_EMAIL: "kit@example.invalid", GIT_COMMITTER_NAME: "Kit Test", GIT_COMMITTER_EMAIL: "kit@example.invalid", GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir() };

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const fail = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A bare remote seeded with a README, two plugins and a marketplace file; and a working clone of it to push from outside. */
function seededRemote(): { root: string; bare: string; outside: string; seed: string } {
	const root = mkdtempSync(join(tmpdir(), "tunelo-kit-publish-"));
	const bare = join(root, "remote.git");
	git(root, "init", "--quiet", "--bare", "-b", "main", bare);
	const outside = join(root, "outside");
	git(root, "clone", "--quiet", bare, outside);
	const write = (path: string, content: string) => {
		mkdirSync(join(outside, path, ".."), { recursive: true });
		writeFileSync(join(outside, path), content);
	};
	write("README.md", "The marketplace.\n");
	write("plugins/old-kit/.claude-plugin/plugin.json", '{"name":"old-kit"}\n');
	write("plugins/beta-kit/.claude-plugin/plugin.json", '{"name":"beta-kit"}\n');
	write("plugins/alpha-kit/stale.md", "left from the previous version\n");
	write(".claude-plugin/marketplace.json", "{}\n");
	git(outside, "add", "-A");
	git(outside, "commit", "--quiet", "-m", "seed");
	git(outside, "push", "--quiet", "origin", "HEAD:refs/heads/main");
	return { root, bare, outside, seed: git(outside, "rev-parse", "HEAD") };
}

const ALPHA_FILES = [
	{ path: ".claude-plugin/plugin.json", content: '{"name":"alpha-kit","version":"1.0.1"}\n' },
	{ path: "skills/alpha/SKILL.md", content: "---\nname: alpha\ndescription: Alpha steps\n---\nDo it.\n" },
	{ path: "scripts/run.sh", content: "#!/bin/sh\necho ok\n", executable: true },
];

const CLAIM_PLUGINS = [
	{ name: "alpha-kit", scope: "global", repo: "", description: "Alpha steps", deleted: false, version: "1.0.1", status: "approved", sha256: "x", files: ALPHA_FILES },
	{ name: "beta-kit", scope: "global", repo: "", description: "Beta steps", deleted: false, version: "2.0.0", status: "published", sha256: "y" },
	// Published, yet not in the clone: left out of marketplace.json rather than listed without a folder.
	{ name: "gamma-kit", scope: "global", repo: "", description: "Gamma", deleted: false, version: "1.0.0", status: "published", sha256: "z" },
	{ name: "old-kit", scope: "global", repo: "", description: "Old", deleted: true, version: "1.2.0", status: "published", sha256: "w" },
];

function fakeKit(claim: unknown) {
	const calls: { tool: KitTool; args: Record<string, unknown> }[] = [];
	const doneErrors: string[] = [];
	return {
		calls,
		doneErrors,
		done: () => calls.filter((c) => c.tool === "kit_publish_done").map((c) => c.args),
		call: async (tool: KitTool, args: Record<string, unknown>): Promise<CallToolResult> => {
			calls.push({ tool, args });
			if (tool === "kit_publish_claim") return json(claim);
			if (tool === "kit_publish_done") {
				const error = doneErrors.shift();
				return error !== undefined ? fail(error) : json({ published: 1 });
			}
			return fail("unexpected tool");
		},
	};
}

/** Plain git in the clone (the machine's safe settings refuse a local remote), with a hook before each push. */
function depsOf(remote: { root: string; bare: string }, kit: ReturnType<typeof fakeKit>, beforePush?: () => "fail" | undefined): KitPublishDeps & { lines: string[] } {
	const clone = marketplaceClone(join(remote.root, "data"));
	const lines: string[] = [];
	const plain: KitGit = (args) => runProgram("git", args, { cwd: clone, env: GIT_ENV });
	return {
		lines,
		call: kit.call,
		machine: "test-machine",
		marketplace: MARKETPLACE,
		clone,
		git: async (args) => {
			if (args[0] === "push" && beforePush?.() === "fail") return { code: 1, stdout: "", stderr: "rejected", missing: false };
			return plain(args);
		},
		cloneRepo: async () => {
			execFileSync("git", ["clone", "--quiet", remote.bare, clone], { env: GIT_ENV, stdio: "pipe" });
		},
		log: (line) => lines.push(line),
	};
}

describe("publishing the AI kit", () => {
	test("rebuilds plugins/ and the marketplace file from the claim, commits once and marks the versions published", async () => {
		const remote = seededRemote();
		const kit = fakeKit({ lease: true, lease_until: "2026-12-15T07:00:00Z", plugins: CLAIM_PLUGINS });
		const result = await publishApproved(depsOf(remote, kit));
		const head = git(remote.bare, "rev-parse", "main");
		expect(result).toEqual({ claimed: true, commit: head, published: 1 });
		expect(git(remote.bare, "log", "-1", "--format=%s", "main")).toBe("release alpha-kit 1.0.1; remove old-kit");
		// Only the plugins and the marketplace file changed; the README stays.
		const changed = git(remote.bare, "diff", "--name-only", remote.seed, "main").split("\n").sort();
		expect(changed.every((p) => p.startsWith("plugins/") || p === ".claude-plugin/marketplace.json")).toBe(true);
		expect(git(remote.bare, "show", "main:README.md")).toBe("The marketplace.");
		const tree = git(remote.bare, "ls-tree", "-r", "main");
		expect(tree).not.toContain("plugins/old-kit");
		// The folder holds exactly the bundle, the script executable.
		expect(tree).not.toContain("plugins/alpha-kit/stale.md");
		expect(tree).toMatch(/100755 blob \w+\s+plugins\/alpha-kit\/scripts\/run\.sh/);
		expect(tree).toMatch(/100644 blob \w+\s+plugins\/alpha-kit\/skills\/alpha\/SKILL\.md/);
		const market = JSON.parse(git(remote.bare, "show", "main:.claude-plugin/marketplace.json")) as { name: string; owner: { name: string }; plugins: unknown[] };
		expect(market).toEqual({
			name: "example-market",
			owner: { name: "example-owner" },
			plugins: [
				{ name: "alpha-kit", description: "Alpha steps", version: "1.0.1", source: "./plugins/alpha-kit" },
				{ name: "beta-kit", description: "Beta steps", version: "2.0.0", source: "./plugins/beta-kit" },
			],
		});
		expect(kit.done()).toEqual([{ machine: "test-machine", commit: head, versions: [{ name: "alpha-kit", version: "1.0.1" }], op_id: expect.stringMatching(/^kit:publish:/) }]);
	});

	test("does nothing without the lease", async () => {
		const remote = seededRemote();
		const kit = fakeKit({ lease: false, plugins: [] });
		expect(await publishApproved(depsOf(remote, kit))).toEqual({ claimed: false, published: 0 });
		expect(git(remote.bare, "rev-parse", "main")).toBe(remote.seed);
		expect(kit.done()).toEqual([]);
	});

	test("a push turned away is tried once more on top of the remote's new commit", async () => {
		const remote = seededRemote();
		const kit = fakeKit({ lease: true, plugins: CLAIM_PLUGINS });
		let pushes = 0;
		const deps = depsOf(remote, kit, () => {
			pushes++;
			if (pushes === 1) {
				// Someone pushed meanwhile: this machine's push is no longer a fast-forward.
				writeFileSync(join(remote.outside, "NOTES.md"), "an outside change\n");
				git(remote.outside, "add", "NOTES.md");
				git(remote.outside, "commit", "--quiet", "-m", "outside");
				git(remote.outside, "push", "--quiet", "origin", "HEAD:refs/heads/main");
			}
			return undefined;
		});
		const result = await publishApproved(deps);
		expect(pushes).toBe(2);
		expect(result.error).toBeUndefined();
		expect(git(remote.bare, "show", "main:NOTES.md")).toBe("an outside change");
		expect(git(remote.bare, "log", "-1", "--format=%s", "main")).toBe("release alpha-kit 1.0.1; remove old-kit");
		expect(kit.done()).toHaveLength(1);
		expect(kit.done()[0]?.commit).toBe(git(remote.bare, "rev-parse", "main"));
	});

	test("stops with push_failed when the second push fails too, marking nothing", async () => {
		const remote = seededRemote();
		const kit = fakeKit({ lease: true, plugins: CLAIM_PLUGINS });
		const deps = depsOf(remote, kit, () => "fail");
		expect(await publishApproved(deps)).toEqual({ claimed: true, published: 0, error: "push_failed" });
		expect(deps.lines).toContain("ai kit: publishing stopped (push_failed): rejected");
		expect(git(remote.bare, "rev-parse", "main")).toBe(remote.seed);
		expect(kit.done()).toEqual([]);
	});

	test("marks versions already in the remote published without a new commit, and reports a lost lease", async () => {
		const remote = seededRemote();
		const first = fakeKit({ lease: true, plugins: CLAIM_PLUGINS });
		first.doneErrors.push("kb_kit_not_publisher: the lease ran out");
		const deps = depsOf(remote, first);
		expect((await publishApproved(deps)).error).toBe("kb_kit_not_publisher");
		const pushed = git(remote.bare, "rev-parse", "main");
		// The next round finds the tree as built: no commit, yet the versions are marked.
		const second = fakeKit({ lease: true, plugins: CLAIM_PLUGINS });
		expect(await publishApproved({ ...depsOf(remote, second) })).toEqual({ claimed: true, commit: pushed, published: 1 });
		expect(git(remote.bare, "rev-parse", "main")).toBe(pushed);
	});

	test("refuses a marketplace setting that is not owner/name", async () => {
		const remote = seededRemote();
		const kit = fakeKit({ lease: true, plugins: CLAIM_PLUGINS });
		for (const bad of ["no-slash", "a/b/c", "owner/..", "-x/y", "owner/na me"]) {
			expect(await publishApproved({ ...depsOf(remote, kit), marketplace: bad })).toMatchObject({ claimed: false, error: "bad_marketplace" });
		}
		expect(kit.calls).toEqual([]);
	});

	test("names the release and the removals in one line", () => {
		expect(commitMessage({ released: [{ name: "a-kit", version: "1.0.0" }, { name: "b-kit", version: "2.1.0" }], removed: [] })).toBe("release a-kit 1.0.0, b-kit 2.1.0");
		expect(commitMessage({ released: [], removed: ["c-kit"] })).toBe("remove c-kit");
	});
});
