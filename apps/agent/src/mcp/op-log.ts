// The ids of the writes tunelo sends to an app that takes an `op_id` (the
// Knowledge Base in Chat): the same id sent again is not written twice. Each
// write that acts gets an id here, kept in `mcp-write-ops.json` of the config
// folder with its tool, a digest of its arguments and its state, written
// before the call leaves the machine:
//
// - `pending`: sent, no answer yet. A pending entry found when the service
//   starts again is `unknown`: tunelo stopped before the answer came.
// - `unknown`: the call failed or its answer was lost; it may have been
//   written. The next call of the same tool with the same arguments (a retry,
//   after a restart too) sends the same id, so the app answers what it did
//   the first time instead of writing again.
// - `done`: the app answered that it wrote. Never sent again: the same
//   arguments later are a new write (trashing a document a second time after
//   restoring it).
//
// There is one destination (Chat): an id never goes anywhere else. Entries
// end after a bounded time (done: a day, unknown: a week) and the file keeps
// at most MAX_ENTRIES of them, the oldest dropped first. The arguments are
// never stored, only their digest.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { canonical } from "./write-approvals.js";

export const OP_LOG_FILE = "mcp-write-ops.json";
export const DONE_TTL_MS = 24 * 60 * 60_000;
export const UNKNOWN_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_ENTRIES = 500;

export type OpState = "pending" | "unknown" | "done";

export interface OpEntry {
	opId: string;
	/** `<group> <tool>`. */
	tool: string;
	/** sha256 of the arguments without op_id and confirm_token (canonical JSON). */
	digest: string;
	state: OpState;
	/** When the state last changed (epoch ms). */
	at: number;
}

/** Arguments the digest leaves out: the id itself, and a two-step tool's token (a retry gets a new one). */
const NOT_DIGESTED = new Set(["op_id", "confirm_token"]);

function digestOf(args: Record<string, unknown>): string {
	const kept = Object.fromEntries(Object.entries(args).filter(([key]) => !NOT_DIGESTED.has(key)));
	return createHash("sha256").update(canonical(kept)).digest("base64url");
}

function isEntry(value: unknown): value is OpEntry {
	if (typeof value !== "object" || value === null) return false;
	const e = value as Record<string, unknown>;
	return (
		typeof e.opId === "string" &&
		e.opId !== "" &&
		typeof e.tool === "string" &&
		typeof e.digest === "string" &&
		(e.state === "pending" || e.state === "unknown" || e.state === "done") &&
		typeof e.at === "number" &&
		Number.isFinite(e.at)
	);
}

export class OpLog {
	readonly file: string;
	private entries: OpEntry[] | undefined;

	constructor(
		dir: string,
		private readonly now: () => number = Date.now,
	) {
		this.file = join(dir, OP_LOG_FILE);
	}

	/**
	 * The op_id of a write of `tool` (`<group> <tool>`) with `args` about to be
	 * sent: the id of the same write left `pending` or `unknown`, else a new one.
	 * Recorded as pending on disk before it returns; throws when it cannot be.
	 */
	begin(tool: string, args: Record<string, unknown>): string {
		const entries = this.load();
		const digest = digestOf(args);
		const open = entries.find((e) => e.tool === tool && e.digest === digest && e.state !== "done");
		const entry = open ?? { opId: `tunelo:${randomUUID()}`, tool, digest, state: "pending" as const, at: this.now() };
		entry.state = "pending";
		entry.at = this.now();
		if (!open) entries.push(entry);
		this.save();
		return entry.opId;
	}

	/** The answer came: `done` when the app wrote, `unknown` otherwise (it may have). */
	finish(opId: string, written: boolean): void {
		const entry = this.load().find((e) => e.opId === opId);
		if (!entry) return;
		entry.state = written ? "done" : "unknown";
		entry.at = this.now();
		this.save();
	}

	/** The entries as on disk now (tests, diagnostics). */
	list(): readonly OpEntry[] {
		return [...this.load()];
	}

	private load(): OpEntry[] {
		if (this.entries) return this.entries;
		let raw: unknown;
		try {
			raw = JSON.parse(readFileSync(this.file, "utf8"));
		} catch {
			// No file yet, or one that does not parse: start empty (an id lost here only risks one duplicate).
			raw = undefined;
		}
		const list = Array.isArray((raw as { ops?: unknown } | undefined)?.ops) ? ((raw as { ops: unknown[] }).ops) : [];
		// A write still pending when tunelo stopped may have been written: unknown.
		this.entries = list.filter(isEntry).map((e) => (e.state === "pending" ? { ...e, state: "unknown" as const } : e));
		return this.entries;
	}

	private save(): void {
		const entries = this.load();
		const at = this.now();
		const live = entries.filter((e) => at - e.at < (e.state === "done" ? DONE_TTL_MS : UNKNOWN_TTL_MS));
		live.sort((a, b) => a.at - b.at);
		this.entries = live.slice(Math.max(0, live.length - MAX_ENTRIES));
		writePrivateFile(this.file, `${JSON.stringify({ version: 1, ops: this.entries }, null, 2)}\n`);
	}
}
