/**
 * The AI kit's machine calls to the Knowledge Base on Chat (ADR 0050), made
 * by the service itself with the machine's sign-in (never through a
 * session): the proposals to check and their outcome, a version's files, and
 * the publish lease, the plugins to install and the machine's report. Also the plugin files as the tools carry them, and
 * writing them into a folder: a path that would leave the folder is refused.
 */
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { isInside } from "../accounts/paths.ts";
import { CallFailed, valueOf } from "../memory-sync/kb-memory-client.ts";

/** The kit tools the service calls, by tunelo's names (Chat serves them as kb_*). */
export type KitTool = "kit_review_queue" | "kit_review_put" | "kit_publish_claim" | "kit_publish_done" | "kit_get" | "kit_list" | "kit_machine_report";
export type KitCall = (tool: KitTool, args: Record<string, unknown>) => Promise<CallToolResult>;

/** A plugin's name as the server takes it: also the one folder name it gets in the marketplace. */
export const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_PATH_CHARS = 512;

export interface KitFile {
	path: string;
	content: Buffer;
	executable: boolean;
}

export interface KitProposal {
	id: number;
	name: string;
	/** "" for a new plugin. */
	baseVersion: string;
	bump: string;
	summary: string;
	scope: string;
	repo: string;
	files: KitFile[];
}

export interface KitPublishPlugin {
	name: string;
	description: string;
	deleted: boolean;
	version: string;
	status: string;
	/** The files of a version approved and not published yet; undefined for the rest. */
	files?: KitFile[];
}

export interface KitClaim {
	lease: boolean;
	plugins: KitPublishPlugin[];
}

/** A bundle the server sent that cannot be read as plugin files. */
export class KitUnreadable extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Plugin files as the kit tools carry them; KitUnreadable when they cannot be read. */
export function filesOf(raw: unknown): KitFile[] {
	if (!Array.isArray(raw)) throw new KitUnreadable("files is not a list");
	return raw.map((f) => {
		if (!isRecord(f) || typeof f.path !== "string" || typeof f.content !== "string") throw new KitUnreadable("a file without path or content");
		const encoding = f.encoding ?? "utf8";
		if (encoding !== "utf8" && encoding !== "base64") throw new KitUnreadable("a file of an unknown encoding");
		return { path: f.path, content: Buffer.from(f.content, encoding === "base64" ? "base64" : "utf8"), executable: f.executable === true };
	});
}

/** One proposal of the review queue; KitUnreadable when its files cannot be read. */
export function proposalOf(raw: unknown): KitProposal | undefined {
	if (!isRecord(raw) || !isRecord(raw.version) || typeof raw.version.id !== "number") return undefined;
	const v = raw.version;
	return {
		id: v.id as number,
		name: str(v.name),
		baseVersion: str(v.base_version),
		bump: str(v.bump),
		summary: str(v.summary),
		scope: str(raw.scope),
		repo: str(raw.repo),
		files: filesOf(raw.files),
	};
}

/** The proposals no machine checked yet, oldest first; one whose files cannot be read is given with none and `unreadable`. */
export async function reviewQueue(call: KitCall, limit: number): Promise<(KitProposal & { unreadable?: true })[]> {
	const value = valueOf("kit_review_queue", await call("kit_review_queue", { limit }));
	if (!isRecord(value) || !Array.isArray(value.proposals)) throw new CallFailed("kit_review_queue: not a list");
	return value.proposals.flatMap((raw): (KitProposal & { unreadable?: true })[] => {
		try {
			const p = proposalOf(raw);
			return p ? [p] : [];
		} catch (err) {
			if (!(err instanceof KitUnreadable) || !isRecord(raw) || !isRecord(raw.version) || typeof raw.version.id !== "number") return [];
			return [{ id: raw.version.id, name: str(raw.version.name), baseVersion: "", bump: "", summary: "", scope: "", repo: "", files: [], unreadable: true }];
		}
	});
}

/** The files of an approved version; undefined when the server has no such plugin or version. */
export async function versionFiles(call: KitCall, name: string, version: string): Promise<KitFile[] | undefined> {
	try {
		const value = valueOf("kit_get", await call("kit_get", { name, version }));
		return isRecord(value) ? filesOf(value.files) : undefined;
	} catch (err) {
		if (err instanceof CallFailed && err.code === "kb_not_found") return undefined;
		throw err;
	}
}

export type ReviewOutcome = "approve" | "reject" | "wait";

export interface ReviewPut {
	id: number;
	machine: string;
	outcome: ReviewOutcome;
	report: Record<string, unknown>;
	jev?: Record<string, unknown>;
	reason?: string;
}

/** The idempotency key of a machine write: the same proposal and outcome give the same key, so a retry is not kept twice. */
export function kitOpId(kind: string, content: unknown): string {
	return `kit:${kind}:${createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 40)}`;
}

export async function reviewPut(call: KitCall, put: ReviewPut): Promise<void> {
	const args: Record<string, unknown> = { id: put.id, machine: put.machine, outcome: put.outcome, report: put.report, op_id: kitOpId("review", { id: put.id, outcome: put.outcome }) };
	if (put.jev) args.jev = put.jev;
	if (put.reason !== undefined) args.reason = put.reason;
	valueOf("kit_review_put", await call("kit_review_put", args));
}

/** Takes (or keeps) the publish lease; without it, no plugin is given. */
export async function publishClaim(call: KitCall, machine: string): Promise<KitClaim> {
	const value = valueOf("kit_publish_claim", await call("kit_publish_claim", { machine }));
	if (!isRecord(value)) throw new CallFailed("kit_publish_claim: not an object");
	if (value.lease !== true) return { lease: false, plugins: [] };
	const plugins = (Array.isArray(value.plugins) ? value.plugins : []).flatMap((p): KitPublishPlugin[] => {
		if (!isRecord(p) || typeof p.name !== "string") return [];
		return [
			{
				name: p.name,
				description: str(p.description),
				deleted: p.deleted === true,
				version: str(p.version),
				status: str(p.status),
				...(p.files !== undefined ? { files: filesOf(p.files) } : {}),
			},
		];
	});
	return { lease: true, plugins };
}

export async function publishDone(call: KitCall, machine: string, commit: string, versions: readonly { name: string; version: string }[]): Promise<void> {
	const op_id = kitOpId("publish", { commit, versions });
	valueOf("kit_publish_done", await call("kit_publish_done", { machine, commit, versions, op_id }));
}

/** One of the owner's plugins as kb_kit_list gives it. */
export interface KitListed {
	name: string;
	scope: "global" | "repo";
	/** For scope repo: host/owner/name, lower case; "" otherwise. */
	repo: string;
	deleted: boolean;
}

/** Every plugin of the owner, deleted ones included; one of an unknown name or scope is left out. */
export async function kitList(call: KitCall): Promise<KitListed[]> {
	const value = valueOf("kit_list", await call("kit_list", {}));
	if (!isRecord(value) || !Array.isArray(value.plugins)) throw new CallFailed("kit_list: not a list");
	return value.plugins.flatMap((p): KitListed[] => {
		if (!isRecord(p) || typeof p.name !== "string" || !PLUGIN_NAME.test(p.name)) return [];
		if (p.scope !== "global" && p.scope !== "repo") return [];
		const repo = p.scope === "repo" ? str(p.repo).toLowerCase() : "";
		if (p.scope === "repo" && repo === "") return [];
		return [{ name: p.name, scope: p.scope, repo, deleted: p.deleted === true }];
	});
}

/** Replaces this machine's last report of what it runs. */
export async function machineReport(call: KitCall, machine: string, report: Record<string, unknown>): Promise<void> {
	valueOf("kit_machine_report", await call("kit_machine_report", { machine, report }));
}

/** A file path of a plugin as parts, or undefined when it would leave the plugin's folder (absolute, `..`, a drive, a backslash). */
export function pathParts(path: string): string[] | undefined {
	if (path === "" || path.length > MAX_PATH_CHARS || path.includes("\0") || path.includes("\\") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return undefined;
	const parts = path.split("/");
	return parts.some((p) => p === "" || p === "." || p === "..") ? undefined : parts;
}

/** A path of these files that would leave the plugin's folder; undefined when every one stays inside. */
export function escapingPath(files: readonly KitFile[]): string | undefined {
	return files.find((f) => pathParts(f.path) === undefined)?.path;
}

/**
 * Writes the files under `root` (made when missing), scripts executable.
 * Throws on a path leaving `root` or a link on the way: the folder is the
 * caller's own, freshly emptied, so neither is ever expected.
 */
export function writeFiles(root: string, files: readonly KitFile[]): void {
	mkdirSync(root, { recursive: true, mode: 0o700 });
	for (const file of files) {
		const parts = pathParts(file.path);
		if (!parts) throw new KitUnreadable("a path outside the plugin");
		const target = join(root, ...parts);
		if (!isInside(target, root)) throw new KitUnreadable("a path outside the plugin");
		let dir = root;
		for (const part of parts.slice(0, -1)) {
			dir = join(dir, part);
			try {
				if (lstatSync(dir).isSymbolicLink()) throw new KitUnreadable("a link inside the plugin's folder");
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
				mkdirSync(dir, { mode: 0o755 });
			}
		}
		const mode = file.executable ? 0o755 : 0o644;
		writeFileSync(target, file.content, { mode, flag: "wx" });
		chmodSync(target, mode);
	}
}
