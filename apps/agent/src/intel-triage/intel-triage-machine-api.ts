// The «Tình báo» bot's AI checks' calls to the chat server with the machine
// secret (MachineAgentService: ClaimIntelTriage, PostIntelTriage), in
// Connect JSON. Only the check's plain-text result goes up.
import { call } from "../machine-api.ts";

/** A job this machine took: the item (data from strangers), the guide and the owner's language. */
export interface TriageJob {
	jobId: number;
	kind: "intel" | "arch";
	item: string;
	guide: string;
	notice: string;
	language: string;
	/** Time left to post the result, from when it was taken. */
	leaseMs: number;
}

function num(value: unknown): number {
	const n = typeof value === "string" ? Number(value) : value;
	return typeof n === "number" && Number.isSafeInteger(n) ? n : 0;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Takes the oldest job naming this machine; undefined when none waits (or the answer is not one). */
export async function claimIntelTriage(secret: string): Promise<TriageJob | undefined> {
	const r = await call<Record<string, unknown>>("ClaimIntelTriage", {}, secret);
	const jobId = num(r.jobId);
	const kind = r.itemKind;
	if (jobId <= 0 || (kind !== "intel" && kind !== "arch") || str(r.item) === "") return undefined;
	return { jobId, kind, item: str(r.item), guide: str(r.guide), notice: str(r.notice), language: str(r.language), leaseMs: num(r.leaseMs) };
}

/** Ends a job with its result, or as failed. */
export async function postIntelTriage(secret: string, jobId: number, outcome: { result: string } | { failed: true }): Promise<void> {
	await call("PostIntelTriage", "failed" in outcome ? { jobId, failed: true } : { jobId, result: outcome.result }, secret);
}
