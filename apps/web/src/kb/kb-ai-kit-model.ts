// Reading the AI kit's proposals for «Bộ AI»: which ones wait for the user,
// each check step of the machine's report, and Jev's answer. The report and
// the answer are JSON objects whose shape belongs to the tunelo machine
// (apps/agent's ai-kit review), so everything here reads them defensively:
// an unknown or missing field gives a step "not run", never a crash.
import type { KbAiKitVersion } from "./kb-api.ts";

/** The steps of a machine's check, in the order it runs them. */
export const CHECK_STEPS = ["paths", "validate", "scan", "scripts", "eval"] as const;
export type CheckStep = (typeof CHECK_STEPS)[number];

/** passed, failed, skipped (the machine chose not to run it) or absent (not reached: an earlier step failed). */
export type CheckState = "passed" | "failed" | "skipped" | "absent";

export interface CheckRow {
	readonly step: CheckStep;
	readonly state: CheckState;
	/** What the step found, one short item each (an error, a file and what it holds); empty when nothing to tell. */
	readonly details: readonly string[];
	/** For scripts: how many it checked; for scan: binary files it could not read. 0 when not told. */
	readonly count: number;
}

/** A file the scan flagged, with what it holds. */
export interface CheckFinding {
	readonly path: string;
	readonly kind: string;
}

export type ProposalState = "waiting_owner" | "waiting_machine" | "decided";

/** Where a version stands for the user: a proposal checked by a machine waits for them; one not checked yet waits for a machine. */
export function proposalState(v: Pick<KbAiKitVersion, "status" | "checkReport" | "reviewedBy">): ProposalState {
	if (v.status !== "proposed") return "decided";
	return v.checkReport !== null || v.reviewedBy !== "" ? "waiting_owner" : "waiting_machine";
}

/** The proposals still waiting (for the user or a machine), the oldest first: the queue reads in the order they came. */
export function openProposals(versions: readonly KbAiKitVersion[]): KbAiKitVersion[] {
	return versions.filter((v) => proposalState(v) !== "decided").sort((a, b) => a.proposedAt - b.proposedAt || a.id - b.id);
}

/** The decided versions (approved, published, rejected), the newest first. */
export function decidedVersions(versions: readonly KbAiKitVersion[]): KbAiKitVersion[] {
	return versions.filter((v) => proposalState(v) === "decided").sort((a, b) => b.id - a.id);
}

function record(value: unknown): Readonly<Record<string, unknown>> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function records(value: unknown): Readonly<Record<string, unknown>>[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item: unknown) => {
		const r = record(item);
		return r === null ? [] : [r];
	});
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function okState(step: Readonly<Record<string, unknown>>): CheckState {
	return step.ok === true ? "passed" : "failed";
}

/** The files the scan flagged, with the kind of each finding (secret, ip, machine_name…). */
export function scanFindings(report: Readonly<Record<string, unknown>> | null): CheckFinding[] {
	const scan = record(report?.scan);
	return records(scan?.findings).map((f) => ({ path: text(f.path), kind: text(f.kind) }));
}

/** Each check step of a machine's report as a row, in the order the machine runs them. */
export function checkRows(report: Readonly<Record<string, unknown>> | null): CheckRow[] {
	return CHECK_STEPS.map((step): CheckRow => {
		const raw = record(report?.[step]);
		if (raw === null) return { step, state: "absent", details: [], count: 0 };
		switch (step) {
			case "paths":
				return { step, state: okState(raw), details: [], count: 0 };
			case "validate":
				return { step, state: okState(raw), details: Array.isArray(raw.errors) ? raw.errors.map(text).filter((e) => e !== "") : [], count: 0 };
			case "scan":
				return { step, state: okState(raw), details: scanFindings(report).map((f) => f.path), count: count(raw.binaryFiles) };
			case "scripts":
				return {
					step,
					state: okState(raw),
					details: records(raw.failed).map((f) => `${text(f.path)} (${text(f.tool)}: ${text(f.error)})`),
					count: count(raw.checked),
				};
			case "eval": {
				const status = text(raw.status);
				const state: CheckState = status === "skipped" ? "skipped" : status === "passed" || raw.ok === true ? "passed" : "failed";
				const reason = text(raw.reason);
				return { step, state, details: reason === "" ? [] : [reason], count: 0 };
			}
		}
	});
}

/** One option Jev weighed, with its probability (0–1; null when Jev gave none for it). */
export interface JevOption {
	readonly label: string;
	readonly probability: number | null;
	/** The option Jev chose. */
	readonly chosen: boolean;
}

export interface JevView {
	/** Jev was asked; false when the machine's guard kept the summary from going out. */
	readonly asked: boolean;
	/** confident or unsure; "" when not told. */
	readonly verdict: string;
	/** What the machine's AI proposed: publish or hold; "" when not told. */
	readonly proposal: string;
	/** The machine's abstract summary of the change. */
	readonly summary: string;
	readonly options: readonly JevOption[];
	/** Jev's confidence in itself (0–1); null when not told. */
	readonly confidence: number | null;
}

function probability(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

/** Jev's answer as the machine recorded it; null when there is none. */
export function jevView(jev: Readonly<Record<string, unknown>> | null): JevView | null {
	if (jev === null) return null;
	const labels = Array.isArray(jev.options) ? jev.options.map(text) : [];
	const probabilities = Array.isArray(jev.probabilities) ? jev.probabilities : [];
	const choice = typeof jev.choice === "number" ? jev.choice : -1;
	const n = Math.max(labels.length, probabilities.length);
	const options = Array.from({ length: n }, (_, i): JevOption => ({ label: labels[i] ?? "", probability: probability(probabilities[i]), chosen: i === choice }));
	return {
		asked: jev.asked !== false,
		verdict: text(jev.verdict),
		proposal: text(jev.proposal),
		summary: text(jev.summary),
		options,
		confidence: probability(jev.confidence),
	};
}

/** A probability as a whole percentage ("62%"). */
export function percent(p: number): string {
	return `${Math.round(p * 100)}%`;
}
