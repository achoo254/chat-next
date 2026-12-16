/**
 * Pushes the AI kit's approved versions into the owner's marketplace
 * repository (ADR 0050), from the machine whose config names it
 * (`aiKit.marketplace`, "owner/name"). The server never holds a GitHub key:
 * this machine does it with its own `gh`/git sign-in, while it holds the
 * publish lease (kb_kit_publish_claim).
 *
 * The machine keeps a clone at `<data>/ai-kit/marketplace`, brought to the
 * remote's branch each round. The server sends the files of the versions
 * approved and not published yet only, so only those plugins' folders are
 * rewritten (`plugins/<name>/`, exactly the bundle, scripts executable); a
 * deleted plugin's folder is removed with `git rm` by its checked name; and
 * `.claude-plugin/marketplace.json` is written again from every plugin the
 * server lists. Nothing else in the repository is touched. One commit a
 * round (`release <name> <version>, ...`), pushed; a push turned away (the
 * repository moved on) is tried once more after fetching and rebuilding.
 * Then kb_kit_publish_done marks the versions published in that commit.
 */
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isInside } from "../accounts/paths.ts";
import { CallFailed } from "../memory-sync/kb-memory-client.ts";
import { ghEnv } from "../observatory/ci/gh-runner.ts";
import { gitEnv, safeGitArgs } from "../projects/git.ts";
import { type KitCall, type KitPublishPlugin, PLUGIN_NAME, publishClaim, publishDone, writeFiles } from "./kit-client.ts";
import { failureDetail, type KitRunner, type RunResult } from "./kit-run.ts";

/** A GitHub repository as "owner/name". */
export const MARKETPLACE_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

export function validMarketplace(repo: string): boolean {
	const name = repo.split("/")[1] ?? "";
	return MARKETPLACE_REPO.test(repo) && name !== "." && name !== "..";
}

/** git in the clone: resolves with its result whatever the exit code. */
export type KitGit = (args: readonly string[]) => Promise<RunResult>;

export interface KitPublishDeps {
	call: KitCall;
	machine: string;
	/** The marketplace repository, "owner/name". */
	marketplace: string;
	/** The clone, `marketplaceClone(dataDir)`. */
	clone: string;
	git: KitGit;
	/** Makes the clone at `clone` (its parent exists, it does not); throws a PublishFailed when it cannot. */
	cloneRepo: () => Promise<void>;
	log: (line: string) => void;
}

export interface KitPublishResult {
	/** This machine held the lease this round. */
	claimed: boolean;
	commit?: string;
	published: number;
	/** A short code of what went wrong; undefined when nothing did. */
	error?: string;
}

/** A publish step that failed; `code` is what the machine reports. */
export class PublishFailed extends Error {
	/** The command's last lines, cleaned for the log (failureDetail); "" when none. */
	constructor(
		readonly code: string,
		readonly detail = "",
	) {
		super(code);
	}
}

export const marketplaceClone = (dataDir: string): string => join(dataDir, "ai-kit", "marketplace");

const GIT_TIMEOUT_MS = 120_000;

/** git as the projects run it (no repository-chosen programs, no prompts), in the clone. */
export function cloneGit(run: KitRunner, clone: string): KitGit {
	return (args) => run("git", [...safeGitArgs(), ...args], { cwd: clone, env: gitEnv(), timeoutMs: GIT_TIMEOUT_MS });
}

/** Clones with `gh` (its own sign-in and protocol); with git over https when gh is not installed. */
export function cloneWithGh(run: KitRunner, repo: string, clone: string): () => Promise<void> {
	return async () => {
		const parent = dirname(clone);
		const gh = await run("gh", ["repo", "clone", repo, clone, "--", "--quiet", "--template="], { cwd: parent, env: { ...gitEnv(), ...ghEnv() }, timeoutMs: GIT_TIMEOUT_MS });
		if (gh.code === 0) return;
		if (!gh.missing) throw new PublishFailed("clone_failed", failureDetail(gh));
		const git = await run("git", [...safeGitArgs(), "clone", "--quiet", "--template=", "--", `https://github.com/${repo}.git`, clone], { cwd: parent, env: gitEnv(), timeoutMs: GIT_TIMEOUT_MS });
		if (git.code !== 0) throw new PublishFailed(git.missing ? "git_missing" : "clone_failed", git.missing ? "" : failureDetail(git));
	};
}

async function must(git: KitGit, args: readonly string[], code: string): Promise<RunResult> {
	const r = await git(args);
	if (r.code !== 0) throw new PublishFailed(r.missing ? "git_missing" : code, r.missing ? "" : failureDetail(r));
	return r;
}

/** Refuses a link where the publisher writes: the folder must be the clone's own. */
function assertNoLink(path: string): void {
	try {
		if (lstatSync(path).isSymbolicLink()) throw new PublishFailed("link_in_clone");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
}

/** The clone, made or brought to the remote's branch; the branch's name, and whether the remote has it yet (a new repository has none). */
async function readyClone(deps: KitPublishDeps): Promise<string> {
	const root = dirname(deps.clone);
	if (!isInside(deps.clone, root) || deps.clone === root) throw new PublishFailed("clone_path");
	if (!existsSync(join(deps.clone, ".git"))) {
		// A folder left by a clone that did not finish: its path is fixed, inside tunelo's data.
		rmSync(deps.clone, { recursive: true, force: true });
		mkdirSync(root, { recursive: true, mode: 0o700 });
		await deps.cloneRepo();
	}
	const branch = (await must(deps.git, ["symbolic-ref", "--short", "HEAD"], "no_branch")).stdout.trim();
	if (!/^[A-Za-z0-9._/-]{1,100}$/.test(branch)) throw new PublishFailed("no_branch");
	await toRemote(deps.git, branch);
	return branch;
}

/** The branch as the remote has it, untracked files of the folders the publisher owns removed. */
async function toRemote(git: KitGit, branch: string): Promise<void> {
	await must(git, ["fetch", "--quiet", "origin"], "fetch_failed");
	const remote = await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]);
	if (remote.code === 0) await must(git, ["reset", "--quiet", "--hard", `origin/${branch}`], "reset_failed");
	await must(git, ["clean", "-ffdq", "--", "plugins", ".claude-plugin"], "clean_failed");
}

interface Built {
	released: { name: string; version: string }[];
	removed: string[];
	changed: boolean;
}

/** The marketplace's own name: the repository's, as a plugin name would be written. */
function marketplaceName(repo: string): string {
	const name = (repo.split("/")[1] ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
	return name === "" ? "marketplace" : name;
}

/** Rewrites plugins/ and the marketplace file from the server's list, and stages them. */
async function rebuild(deps: KitPublishDeps, plugins: readonly KitPublishPlugin[]): Promise<Built> {
	const { clone, git } = deps;
	const pluginsDir = join(clone, "plugins");
	const metaDir = join(clone, ".claude-plugin");
	assertNoLink(pluginsDir);
	assertNoLink(metaDir);
	const released: Built["released"] = [];
	const removed: string[] = [];
	for (const p of plugins) {
		if (!PLUGIN_NAME.test(p.name)) {
			deps.log("ai kit: a plugin with a name the marketplace cannot hold was left out");
			continue;
		}
		// A checked name under the clone's own plugins folder: the only folder the publisher ever empties.
		const folder = join(pluginsDir, p.name);
		if (!isInside(folder, pluginsDir) || folder === pluginsDir) throw new PublishFailed("clone_path");
		if (p.deleted) {
			if (!existsSync(folder)) continue;
			await must(git, ["rm", "-r", "--quiet", "--ignore-unmatch", "--", `plugins/${p.name}`], "rm_failed");
			removed.push(p.name);
			continue;
		}
		if (!p.files) continue;
		await must(git, ["rm", "-r", "--quiet", "--ignore-unmatch", "--", `plugins/${p.name}`], "rm_failed");
		// Files git does not track (ignored ones) go too: the folder holds exactly the bundle.
		rmSync(folder, { recursive: true, force: true });
		assertNoLink(folder);
		writeFiles(folder, p.files);
		released.push({ name: p.name, version: p.version });
	}
	const entries = plugins
		.filter((p) => !p.deleted && PLUGIN_NAME.test(p.name))
		.filter((p) => {
			const there = existsSync(join(pluginsDir, p.name, ".claude-plugin", "plugin.json"));
			// The server sends a published version's files no more: a clone without them cannot list the plugin.
			if (!there) deps.log(`ai kit: plugin ${p.name} has no folder in the marketplace; left out of marketplace.json`);
			return there;
		})
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((p) => ({ name: p.name, description: p.description, version: p.version, source: `./plugins/${p.name}` }));
	const [owner = ""] = deps.marketplace.split("/");
	const manifest = { name: marketplaceName(deps.marketplace), owner: { name: owner }, plugins: entries };
	mkdirSync(metaDir, { recursive: true });
	writeFileSync(join(metaDir, "marketplace.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	await must(git, ["add", "-A", "--", "plugins", ".claude-plugin/marketplace.json"], "add_failed");
	// The executable bit as the bundle says, whatever the file system keeps (core.fileMode off on Windows).
	const scripts = plugins.flatMap((p) => (p.files && !p.deleted && PLUGIN_NAME.test(p.name) ? p.files.filter((f) => f.executable).map((f) => `plugins/${p.name}/${f.path}`) : []));
	for (let i = 0; i < scripts.length; i += 50) await must(git, ["update-index", "--chmod=+x", "--", ...scripts.slice(i, i + 50)], "chmod_failed");
	const diff = await git(["diff", "--cached", "--quiet"]);
	if (diff.code !== 0 && diff.code !== 1) throw new PublishFailed(diff.missing ? "git_missing" : "diff_failed");
	return { released, removed, changed: diff.code === 1 };
}

export function commitMessage(built: Pick<Built, "released" | "removed">): string {
	const parts: string[] = [];
	if (built.released.length > 0) parts.push(`release ${built.released.map((r) => `${r.name} ${r.version}`).join(", ")}`);
	if (built.removed.length > 0) parts.push(`remove ${built.removed.join(", ")}`);
	return parts.join("; ") || "update marketplace";
}

/** Rebuilds, commits and pushes; the versions released and whether a commit went out. */
async function buildAndPush(deps: KitPublishDeps, plugins: readonly KitPublishPlugin[], branch: string): Promise<{ built: Built; pushed: boolean; detail: string }> {
	const built = await rebuild(deps, plugins);
	if (!built.changed) return { built, pushed: true, detail: "" };
	await must(deps.git, ["commit", "--quiet", "--no-verify", "-m", commitMessage(built)], "commit_failed");
	const push = await deps.git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
	return { built, pushed: push.code === 0, detail: push.code === 0 ? "" : failureDetail(push) };
}

/** One publish round: claim, rebuild, push, mark published. Never throws: a failure is the result's error code. */
export async function publishApproved(deps: KitPublishDeps): Promise<KitPublishResult> {
	if (!validMarketplace(deps.marketplace)) return { claimed: false, published: 0, error: "bad_marketplace" };
	let claimed = false;
	try {
		const claim = await publishClaim(deps.call, deps.machine);
		if (!claim.lease) return { claimed: false, published: 0 };
		claimed = true;
		const waiting = claim.plugins.some((p) => p.files !== undefined || p.deleted);
		if (!waiting) return { claimed, published: 0 };
		const branch = await readyClone(deps);
		let round = await buildAndPush(deps, claim.plugins, branch);
		if (!round.pushed) {
			// The repository moved on outside: start again from it, once.
			deps.log("ai kit: the marketplace push was turned away; fetching and trying once more");
			await toRemote(deps.git, branch);
			round = await buildAndPush(deps, claim.plugins, branch);
			if (!round.pushed) throw new PublishFailed("push_failed", round.detail);
		}
		if (round.built.released.length === 0) return { claimed, published: 0 };
		const commit = (await must(deps.git, ["rev-parse", "HEAD"], "no_commit")).stdout.trim();
		await publishDone(deps.call, deps.machine, commit, round.built.released);
		deps.log(`ai kit: published ${round.built.released.length} plugin versions`);
		return { claimed, commit, published: round.built.released.length };
	} catch (err) {
		const error = err instanceof PublishFailed ? err.code : err instanceof CallFailed ? (err.code ?? "call_failed") : "publish_failed";
		const detail = err instanceof PublishFailed ? err.detail : "";
		deps.log(`ai kit: publishing stopped (${error})${detail ? `: ${detail}` : ""}`);
		return { claimed, published: 0, error };
	}
}
