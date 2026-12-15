/**
 * The AI kit's part of the memory sync's 10-minute round (ADR 0050): check
 * the proposals waiting (ai-kit-review.ts); on a machine whose config names
 * the marketplace repository, publish the approved versions
 * (ai-kit-publish.ts, unless `aiKit.publish` is false) and install the
 * owner's plugins from it (ai-kit-install.ts); then report what the machine
 * runs (ai-kit-inventory.ts). It runs while the Knowledge Base tools are
 * served and someone is signed in to Chat (the memory sync's own gate); a
 * failure of any part is logged, reported as a short code and never stops
 * the memory's round.
 */
import type { JevClientOptions } from "../advisor/jev-client.ts";
import type { MachineNames } from "../kb/session-distill.ts";
import type { ConsolidateAsk } from "../memory-sync/consolidate.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AiKitSettings } from "../config.ts";
import { CallFailed, SyncStopped } from "../memory-sync/kb-memory-client.ts";
import { errorCode } from "../memory-sync/memory-files.ts";
import { claudeRepoFolders, type GitRemote, gitOrigin } from "../memory-sync/memory-sources.ts";
import { agentKitInstalls } from "../memory-sync/rules-sync.ts";
import { installKit, type KitInstallResult } from "./ai-kit-install.ts";
import { buildReport, InventoryReporter } from "./ai-kit-inventory.ts";
import { reviewProposals, reviewRoot } from "./ai-kit-review.ts";
import { cloneGit, cloneWithGh, marketplaceClone, publishApproved, validMarketplace } from "./ai-kit-publish.ts";
import { claudePluginCli, claudePluginManager } from "./claude-plugin-cli.ts";
import type { KitCall } from "./kit-client.ts";
import { type KitRunner, runProgram } from "./kit-run.ts";

export interface AiKitDeps {
	/** The Knowledge Base tools are served on this machine. */
	enabled: () => boolean;
	/** The machine's `aiKit` settings (config.ts). */
	settings: () => AiKitSettings;
	machine: () => string;
	call: KitCall;
	dataDir: string;
	names: MachineNames;
	findClaude: () => Promise<string | null>;
	ai: () => Promise<{ ask: ConsolidateAsk } | undefined>;
	jevKey: () => Promise<string | undefined>;
	jev?: JevClientOptions;
	run?: KitRunner;
	/** Claude Code's folder (`~/.claude`) and the user's home. */
	claudeHome: string;
	home: string;
	/** tunelo's version, for the report. */
	version: string;
	git?: GitRemote;
	now?: () => number;
	log: (line: string) => void;
}

export class AiKit {
	private readonly run: KitRunner;
	private readonly reporter: InventoryReporter;

	constructor(private readonly deps: AiKitDeps) {
		this.run = deps.run ?? runProgram;
		this.reporter = new InventoryReporter(deps.call, deps.now);
	}

	/** One round: review, publish, install, report. Never throws. */
	async round(signal: AbortSignal): Promise<void> {
		const { deps } = this;
		if (!deps.enabled()) return;
		const machine = deps.machine();
		const errors: { review?: string; publish?: string } = {};
		try {
			const r = await reviewProposals({
				call: deps.call,
				machine,
				dataDir: deps.dataDir,
				names: deps.names,
				cli: claudePluginCli(deps.findClaude, this.run, reviewRoot(deps.dataDir)),
				run: this.run,
				ai: deps.ai,
				jevKey: deps.jevKey,
				...(deps.jev ? { jev: deps.jev } : {}),
				signal,
				log: deps.log,
			});
			if (r.approved + r.rejected + r.waiting + r.left > 0) deps.log(`ai kit: reviewed approved=${r.approved} rejected=${r.rejected} waiting=${r.waiting} left=${r.left}`);
		} catch (err) {
			errors.review = err instanceof SyncStopped ? err.code : err instanceof CallFailed ? (err.code ?? "call_failed") : errorCode(err);
			if (!signal.aborted) deps.log(`ai kit: the review stopped (${err instanceof SyncStopped ? err.code : err instanceof CallFailed ? err.message : errorCode(err)})`);
		}
		if (signal.aborted) return;
		const settings = deps.settings();
		const marketplace = settings.marketplace;
		let install: KitInstallResult | undefined;
		if (marketplace !== undefined && !validMarketplace(marketplace)) {
			deps.log("ai kit: aiKit.marketplace is not an owner/name repository; nothing is published or installed");
			errors.publish = "bad_marketplace";
		} else if (marketplace !== undefined) {
			if (settings.publish) {
				const clone = marketplaceClone(deps.dataDir);
				const published = await publishApproved({
					call: deps.call,
					machine,
					marketplace,
					clone,
					git: cloneGit(this.run, clone),
					cloneRepo: cloneWithGh(this.run, marketplace, clone),
					log: deps.log,
				});
				if (published.error) errors.publish = published.error;
			}
			if (signal.aborted) return;
			install = await this.install(marketplace, settings.replaceSkills);
		}
		if (signal.aborted) return;
		try {
			const report = buildReport({ tunelo: deps.version, claudeHome: deps.claudeHome, agentKit: agentKitInstalls(deps.home), errors, ...(install ? { install } : {}) });
			await this.reporter.send(machine, report, deps.log);
		} catch (err) {
			deps.log(`ai kit: the machine report was not made (${errorCode(err)})`);
		}
	}

	private async install(marketplace: string, replaceSkills: boolean): Promise<KitInstallResult> {
		const { deps } = this;
		const cwd = join(deps.dataDir, "ai-kit");
		mkdirSync(cwd, { recursive: true, mode: 0o700 });
		return installKit({
			call: deps.call,
			marketplace,
			cli: claudePluginManager(deps.findClaude, this.run, cwd),
			run: this.run,
			dataDir: deps.dataDir,
			claudeHome: deps.claudeHome,
			folders: () => claudeRepoFolders(deps.claudeHome, deps.home, deps.git ?? gitOrigin),
			agentKit: () => agentKitInstalls(deps.home),
			replaceSkills,
			log: deps.log,
		});
	}
}
