/**
 * The AI kit's part of the memory sync's 10-minute round (ADR 0050): check
 * the proposals waiting (ai-kit-review.ts), then, on the machine whose config
 * names the marketplace repository, publish the approved versions
 * (ai-kit-publish.ts). It runs while the Knowledge Base tools are served and
 * someone is signed in to Chat (the memory sync's own gate); a failure of
 * either part is logged and never stops the memory's round.
 */
import type { JevClientOptions } from "../advisor/jev-client.ts";
import type { MachineNames } from "../kb/session-distill.ts";
import type { ConsolidateAsk } from "../memory-sync/consolidate.ts";
import { CallFailed, SyncStopped } from "../memory-sync/kb-memory-client.ts";
import { errorCode } from "../memory-sync/memory-files.ts";
import { reviewProposals, reviewRoot } from "./ai-kit-review.ts";
import { cloneGit, cloneWithGh, marketplaceClone, publishApproved, validMarketplace } from "./ai-kit-publish.ts";
import { claudePluginCli } from "./claude-plugin-cli.ts";
import type { KitCall } from "./kit-client.ts";
import { type KitRunner, runProgram } from "./kit-run.ts";

export interface AiKitDeps {
	/** The Knowledge Base tools are served on this machine. */
	enabled: () => boolean;
	/** The marketplace repository ("owner/name") this machine publishes to; undefined: it does not publish. */
	marketplace: () => string | undefined;
	machine: () => string;
	call: KitCall;
	dataDir: string;
	names: MachineNames;
	findClaude: () => Promise<string | null>;
	ai: () => Promise<{ ask: ConsolidateAsk } | undefined>;
	jevKey: () => Promise<string | undefined>;
	jev?: JevClientOptions;
	run?: KitRunner;
	log: (line: string) => void;
}

export class AiKit {
	private readonly run: KitRunner;

	constructor(private readonly deps: AiKitDeps) {
		this.run = deps.run ?? runProgram;
	}

	/** One round: review, then publish. Never throws. */
	async round(signal: AbortSignal): Promise<void> {
		const { deps } = this;
		if (!deps.enabled()) return;
		const machine = deps.machine();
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
			if (!signal.aborted) deps.log(`ai kit: the review stopped (${err instanceof SyncStopped ? err.code : err instanceof CallFailed ? err.message : errorCode(err)})`);
		}
		const marketplace = deps.marketplace();
		if (signal.aborted || marketplace === undefined) return;
		if (!validMarketplace(marketplace)) {
			deps.log("ai kit: aiKit.marketplace is not an owner/name repository; nothing is published");
			return;
		}
		const clone = marketplaceClone(deps.dataDir);
		await publishApproved({
			call: deps.call,
			machine,
			marketplace,
			clone,
			git: cloneGit(this.run, clone),
			cloneRepo: cloneWithGh(this.run, marketplace, clone),
			log: deps.log,
		});
	}
}
