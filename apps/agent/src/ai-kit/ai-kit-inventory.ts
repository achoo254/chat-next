/**
 * What AI kit this machine runs, as kb_kit_machine_report keeps it for the
 * owner's web page (ADR 0050): the owner's plugins with their installed
 * version and whether they are on, the marketplace's name and how its last
 * update went, other marketplaces' plugins (name, marketplace, version), how
 * many skills AgentKit installed and its kits' versions, tunelo's version,
 * and the last failures of the review, publishing and installing as short
 * codes. Names, versions and codes only: anything else (a path, a user or
 * host name) does not fit the patterns and is left out. Under 64 KiB: the
 * lists are cut and the report says so.
 *
 * Sent when it changed since the last report sent, else once an hour so the
 * page shows the machine is alive; a send that failed is tried next round.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentKitInstall } from "../memory-sync/rules-sync.ts";
import type { KitInstallError, KitInstallResult } from "./ai-kit-install.ts";
import { agentKitSkillNames } from "./ai-kit-skills.ts";
import type { InstalledPlugin } from "./claude-plugin-cli.ts";
import { type KitCall, machineReport } from "./kit-client.ts";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_LIST = 300;
/** The server's bound is 64 KiB; kept below it. */
export const MAX_REPORT_BYTES = 60 * 1024;
const RESEND_MS = 60 * 60_000;

const name = (v: string): string | undefined => (NAME.test(v) ? v : undefined);
const version = (v: string): string => (VERSION.test(v) ? v : "");
const code = (v: string | undefined): string | undefined => (v !== undefined && CODE.test(v) ? v : v === undefined ? undefined : "error");

export interface InventoryInput {
	tunelo: string;
	claudeHome: string;
	/** This round's install; undefined on a machine that does not install. */
	install?: KitInstallResult;
	agentKit: AgentKitInstall[];
	errors: { review?: string; publish?: string };
}

/** Plugin installs as Claude Code's `plugins/installed_plugins.json` records them (whether they are on is not there). */
export function installedFromFiles(claudeHome: string): InstalledPlugin[] {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(join(claudeHome, "plugins", "installed_plugins.json"), "utf8"));
	} catch {
		return [];
	}
	const plugins = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).plugins : undefined;
	if (typeof plugins !== "object" || plugins === null) return [];
	return Object.entries(plugins).flatMap(([id, entries]): InstalledPlugin[] => {
		const at = id.lastIndexOf("@");
		if (at <= 0 || !Array.isArray(entries)) return [];
		const user = entries.find((e) => typeof e === "object" && e !== null && (e as Record<string, unknown>).scope === "user") ?? entries[0];
		const e = typeof user === "object" && user !== null ? (user as Record<string, unknown>) : {};
		return [{ id, name: id.slice(0, at), marketplace: id.slice(at + 1), version: typeof e.version === "string" ? e.version : "", scope: typeof e.scope === "string" ? e.scope : "", enabled: false, installPath: "" }];
	});
}

/** The marketplace names Claude Code's `plugins/known_marketplaces.json` holds. */
function knownMarketplaces(claudeHome: string): string[] {
	try {
		const raw: unknown = JSON.parse(readFileSync(join(claudeHome, "plugins", "known_marketplaces.json"), "utf8"));
		return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? Object.keys(raw) : [];
	} catch {
		return [];
	}
}

/** One entry per plugin, the user-scope install first. */
function byPlugin(installs: readonly InstalledPlugin[]): InstalledPlugin[] {
	const out = new Map<string, InstalledPlugin>();
	for (const p of installs) {
		const seen = out.get(p.id);
		if (!seen || (seen.scope !== "user" && p.scope === "user")) out.set(p.id, p);
	}
	return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

const errorList = (errors: readonly KitInstallError[]) => errors.flatMap((e) => (code(e.code) ? [{ code: code(e.code), ...(e.plugin && name(e.plugin) ? { plugin: e.plugin } : {}) }] : []));

/** The report, cut to fit. */
export function buildReport(input: InventoryInput): Record<string, unknown> {
	const { install } = input;
	const mp = install?.marketplace?.name;
	const all = byPlugin(install?.installed ?? installedFromFiles(input.claudeHome));
	const owner = install?.plugins?.filter((p) => !p.deleted) ?? [];
	const plugins = owner.flatMap((p) => {
		const have = all.find((i) => i.marketplace === mp && i.name === p.name);
		return [{ name: p.name, scope: p.scope, version: version(have?.version ?? ""), installed: have !== undefined, enabled: p.scope === "global" ? have?.enabled === true : (install?.enabledIn[p.name] ?? 0) > 0, ...(p.scope === "repo" ? { projects: install?.enabledIn[p.name] ?? 0 } : {}) }];
	});
	const thirdParty = all
		.filter((p) => p.marketplace !== mp)
		.flatMap((p) => {
			const n = name(p.name);
			const m = name(p.marketplace);
			return n && m ? [{ name: n, marketplace: m, version: version(p.version) }] : [];
		});
	const marketplaces = knownMarketplaces(input.claudeHome).filter((m) => m !== mp && NAME.test(m));
	const skills = agentKitSkillNames(input.agentKit, join(input.claudeHome, "skills"));
	const kits = input.agentKit.flatMap((k) => (name(k.runtime) && name(k.kit) ? [{ runtime: k.runtime, kit: k.kit, version: version(k.version) }] : []));
	const errors: Record<string, unknown> = {};
	if (code(input.errors.review)) errors.review = code(input.errors.review);
	if (code(input.errors.publish)) errors.publish = code(input.errors.publish);
	if (install && install.errors.length > 0) errors.install = errorList(install.errors);
	const report: Record<string, unknown> = {
		tunelo: version(input.tunelo),
		...(install?.marketplace && name(install.marketplace.name) ? { marketplace: { name: install.marketplace.name, update: code(install.marketplace.update) } } : {}),
		plugins: plugins.slice(0, MAX_LIST),
		third_party: thirdParty.slice(0, MAX_LIST),
		marketplaces: marketplaces.slice(0, MAX_LIST),
		agentkit: { skills: skills.size, kits: kits.slice(0, 20) },
		...(install ? { replaced_skills: install.replaced } : {}),
		errors,
	};
	let truncated = plugins.length > MAX_LIST || thirdParty.length > MAX_LIST || marketplaces.length > MAX_LIST;
	const size = () => Buffer.byteLength(JSON.stringify(report));
	for (const key of ["third_party", "marketplaces", "plugins"] as const) {
		while (size() > MAX_REPORT_BYTES && (report[key] as unknown[]).length > 0) {
			report[key] = (report[key] as unknown[]).slice(0, Math.floor((report[key] as unknown[]).length / 2));
			truncated = true;
		}
	}
	if (truncated) report.truncated = true;
	return report;
}

/** Sends the machine's report when it changed, else once an hour. */
export class InventoryReporter {
	private lastHash = "";
	private lastAt = 0;

	constructor(
		private readonly call: KitCall,
		private readonly now: () => number = Date.now,
	) {}

	/** Whether a report went out. Never throws: a failure is logged and tried next round. */
	async send(machine: string, report: Record<string, unknown>, log: (line: string) => void): Promise<boolean> {
		const hash = createHash("sha256").update(JSON.stringify(report)).digest("hex");
		const now = this.now();
		if (hash === this.lastHash && now - this.lastAt < RESEND_MS) return false;
		try {
			await machineReport(this.call, machine, report);
		} catch (err) {
			log(`ai kit: the machine report was not sent (${err instanceof Error ? err.message.slice(0, 80) : "error"})`);
			return false;
		}
		this.lastHash = hash;
		this.lastAt = now;
		return true;
	}
}
