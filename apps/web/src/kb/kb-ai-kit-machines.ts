// What each machine runs, for «Bộ AI»: the machine's report is a JSON
// object whose shape belongs to the tunelo machine (apps/agent's ai-kit
// inventory), read defensively here: a missing or odd field reads as absent.
import type { KbAiKitMachine, KbAiKitPlugin } from "./kb-api.ts";

/** One owner plugin on one machine. */
export interface MachinePlugin {
	/** missing: not installed; off: installed, enabled nowhere; behind: another version than the latest; ok. */
	readonly state: "missing" | "off" | "behind" | "ok";
	/** The installed version; "" when not installed. */
	readonly version: string;
}

export interface MachineError {
	/** review, publish or install. */
	readonly stage: string;
	readonly code: string;
	readonly plugin: string;
}

export interface ThirdParty {
	readonly name: string;
	readonly marketplace: string;
	readonly version: string;
}

export interface MachineView {
	readonly machine: string;
	readonly reportedAt: number;
	readonly publisher: boolean;
	readonly tunelo: string;
	/** The marketplace's name; "" when the machine does not install. */
	readonly marketplace: string;
	readonly errors: readonly MachineError[];
	readonly thirdParty: readonly ThirdParty[];
	/** AgentKit skills the machine has. */
	readonly agentKitSkills: number;
	/** The report was cut to fit. */
	readonly truncated: boolean;
	/** By plugin name. */
	readonly plugins: ReadonlyMap<string, MachinePlugin>;
}

type Obj = Readonly<Record<string, unknown>>;

function obj(value: unknown): Obj | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Obj) : null;
}

function objs(value: unknown): Obj[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((v: unknown): Obj[] => {
		const o = obj(v);
		return o === null ? [] : [o];
	});
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** One machine's report against the owner's plugins (their latest version decides "behind"). */
export function machineView(m: KbAiKitMachine, owned: readonly KbAiKitPlugin[]): MachineView {
	const r = m.report ?? {};
	const latest = new Map(owned.map((p) => [p.name, p.latestVersion]));
	const plugins = new Map<string, MachinePlugin>();
	for (const p of objs(r.plugins)) {
		const name = str(p.name);
		if (name === "") continue;
		const version = p.installed === true ? str(p.version) : "";
		const want = latest.get(name) ?? "";
		const state: MachinePlugin["state"] = p.installed !== true ? "missing" : p.enabled !== true ? "off" : want !== "" && version !== want ? "behind" : "ok";
		plugins.set(name, { state, version });
	}
	const errs = obj(r.errors) ?? {};
	const errors: MachineError[] = [];
	for (const stage of ["review", "publish"]) if (str(errs[stage]) !== "") errors.push({ stage, code: str(errs[stage]), plugin: "" });
	for (const e of objs(errs.install)) if (str(e.code) !== "") errors.push({ stage: "install", code: str(e.code), plugin: str(e.plugin) });
	return {
		machine: m.machine,
		reportedAt: m.reportedAt,
		publisher: m.publisher,
		tunelo: str(r.tunelo),
		marketplace: str(obj(r.marketplace)?.name),
		errors,
		thirdParty: objs(r.third_party).map((t) => ({ name: str(t.name), marketplace: str(t.marketplace), version: str(t.version) })),
		agentKitSkills: count(obj(r.agentkit)?.skills),
		truncated: r.truncated === true,
		plugins,
	};
}

/** A plugin as a machine that does not report it sees it: not installed. */
export const MISSING: MachinePlugin = { state: "missing", version: "" };
