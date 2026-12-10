/**
 * Sends what the AI tools wrote on their own to the memory on Chat
 * (kb_remember, in the entry's scope), then moves the file to tunelo's
 * backup folder (`<data>/memory-sync/harvested/<repo|global>/<day>-<name>`,
 * never deleted) and drops its lines from Claude's MEMORY.md: the next render
 * writes it back from the memory. An Antigravity item stays where it is and
 * is remembered as harvested.
 *
 * Kept on the machine, untouched: an entry that reads like an incident
 * record, one holding a credential, one the server refused, one with nothing
 * to send, and one that changed while it was sent (the next round takes it).
 * A fact its topic already holds (titles compared as the server folds them)
 * is not sent again.
 *
 * A fact of every repository and machine goes through the machine-wide
 * review first (global-gate.ts, ADR 0047): sent only when Jev confidently
 * says to share it. One it keeps from the memory (a repeat, one that would
 * override a repository's own memory, or an unsure answer) is not sent; its
 * file still goes to the backup folder. With no review possible yet (no AI,
 * no Jev key) the entry waits, untouched, for a later round.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isInside } from "../accounts/paths.ts";
import { FactRefused, type KbMemoryCall, remember, type SyncTopic } from "./kb-memory-client.ts";
import { errorCode, moveAside, readTextIfAny, withoutLinksTo, writeTextFile } from "./memory-files.ts";
import type { GateDecision, GateItem } from "./global-gate.ts";
import type { HarvestEntry, HarvestPart } from "./memory-sources.ts";
import { factOfLine, foldTitle, looksLikeIncident, looksLikeSecret, repoSlug, topicOf } from "./memory-text.ts";

export interface HarvestResult {
	sent: number;
	moved: number;
	skippedIncident: number;
	skippedSecret: number;
	refused: number;
	/** Facts of every repository and machine the review kept from the memory. */
	keptByReview: number;
}

export interface HarvestDeps {
	call: KbMemoryCall;
	dataDir: string;
	now: () => number;
	log: (line: string) => void;
	/** An Antigravity item was sent: it is not sent again with the same content. */
	markHarvested?: (path: string, hash: string) => void;
	/** The machine-wide review of a fact of every repository and machine; none sends them as they are. */
	reviewGeneral?: (item: GateItem) => Promise<GateDecision>;
}

export const harvestFolder = (dataDir: string): string => join(dataDir, "memory-sync", "harvested");

const dayOf = (at: number): string => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Saigon", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

const scopeKey = (repo: string, machine: string, title: string): string => `${repo}\n${machine}\n${foldTitle(title)}`;

/** The facts held now: in the memory as read, and sent this round. */
class Held {
	private readonly sent = new Map<string, Set<string>>();
	private readonly sentAll = new Set<string>();

	constructor(private readonly topics: readonly SyncTopic[]) {}

	/** The topic of a part as read, if any. */
	topicOf(part: HarvestPart, title: string): SyncTopic | undefined {
		return this.topics.find((t) => t.chatId === null && t.repo === part.repo && t.machine === part.machine && foldTitle(t.title) === foldTitle(title));
	}

	has(part: HarvestPart, title: string, fact: string): boolean {
		const own = this.sent.get(scopeKey(part.repo, part.machine, title));
		if (own?.has(fact)) return true;
		if (part.against !== "topic" && this.sentAll.has(fact)) return true;
		const read = part.against === "all" ? this.topics : part.against === "general" ? this.topics.filter((t) => t.repo === "" && t.machine === "") : [this.topicOf(part, title)];
		return read.some((t) => t !== undefined && t.chatId === null && t.lines.some((l) => factOfLine(l.text) === fact));
	}

	add(part: HarvestPart, title: string, fact: string): void {
		const key = scopeKey(part.repo, part.machine, title);
		this.sent.set(key, (this.sent.get(key) ?? new Set()).add(fact));
		this.sentAll.add(fact);
	}
}

/** Sends every entry; a stop (paused memory, old server) or a failed call throws and leaves the rest for the next round. */
export async function harvest(entries: readonly HarvestEntry[], topics: readonly SyncTopic[], deps: HarvestDeps): Promise<HarvestResult> {
	const result: HarvestResult = { sent: 0, moved: 0, skippedIncident: 0, skippedSecret: 0, refused: 0, keptByReview: 0 };
	const held = new Held(topics);
	for (const entry of entries) {
		if (looksLikeIncident(entry.text)) {
			result.skippedIncident++;
			continue;
		}
		if (looksLikeSecret(entry.text)) {
			result.skippedSecret++;
			continue;
		}
		const source = createHash("sha256").update(`${entry.path}\n${entry.text}`).digest("hex").slice(0, 16);
		let facts = 0;
		let waits = false;
		try {
			for (const part of entry.parts) {
				const asked = topicOf(part.topic);
				if (asked === "") continue;
				// An existing topic keeps its own title.
				const title = held.topicOf(part, asked)?.title ?? asked;
				const salt = `${held.topicOf(part, title)?.version ?? 0}:${source}`;
				facts += part.facts.length;
				const fresh = part.facts.filter((fact) => !held.has(part, title, fact));
				if (fresh.length === 0) continue;
				if (part.repo === "" && part.machine === "" && deps.reviewGeneral) {
					const decision = await deps.reviewGeneral({ kind: "memory", title, text: fresh.join("\n") });
					if (decision === "unavailable") {
						waits = true;
						break;
					}
					if (decision !== "share") {
						result.keptByReview += fresh.length;
						deps.log(`memory sync: the review kept ${fresh.length} machine-wide facts from the memory (${decision})`);
						continue;
					}
				}
				for (const fact of fresh) {
					await remember(deps.call, { topic: title, fact, repo: part.repo, machine: part.machine, salt });
					held.add(part, title, fact);
					result.sent++;
				}
			}
		} catch (err) {
			if (!(err instanceof FactRefused)) throw err;
			result.refused++;
			deps.log(`memory sync: a ${entry.tool} memory entry was refused (${err.message})`);
			continue;
		}
		if (waits || (facts === 0 && entry.rendering !== true)) continue;
		if (entry.itemHash !== undefined) {
			deps.markHarvested?.(entry.path, entry.itemHash);
			continue;
		}
		if (putAside(entry, deps)) result.moved++;
	}
	return result;
}

/** Moves a sent file to the backup folder and drops its MEMORY.md lines; false when it changed since it was read or could not be moved. */
function putAside(entry: HarvestEntry, deps: HarvestDeps): boolean {
	try {
		if (readTextIfAny(entry.path) !== entry.text) {
			deps.log(`memory sync: a ${entry.tool} memory entry changed while it was sent; it waits for the next round`);
			return false;
		}
		const repo = entry.parts[0]?.repo ?? "";
		const root = harvestFolder(deps.dataDir);
		const target = join(root, repo === "" ? "global" : repoSlug(repo), `${dayOf(deps.now())}-${entry.backupName}`);
		if (!isInside(target, root)) return false;
		moveAside(entry.path, target);
	} catch (err) {
		deps.log(`memory sync: a ${entry.tool} memory entry was sent but not moved aside (${errorCode(err)})`);
		return false;
	}
	if (entry.index !== undefined) {
		const name = entry.path.split(/[\\/]/).pop() ?? "";
		try {
			writeTextFile(entry.index, (old) => (old === undefined ? null : withoutLinksTo(old, name)));
		} catch (err) {
			deps.log(`memory sync: MEMORY.md was not updated (${errorCode(err)})`);
		}
	}
	return true;
}
