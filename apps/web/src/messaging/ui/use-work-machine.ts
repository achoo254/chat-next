// The machine that runs reply analyses and guesses contact roles: only a
// machine that reported its work credentials (Machine.work_credentials) is
// eligible or listed. The one picked on this device for this (or, before any
// such pick, for the AI box) wins while it is online; else the eligible
// machine online with the newest heartbeat and a tunelo new enough. No such
// machine online: nothing is asked, the stored analysis still shows.
import type { MachineInfo } from "@achoo254/chat-proto/remote/remote";
import { useState } from "react";
import { AGENT_REPLY_ASSISTANT, versionAtLeast } from "../../machines/agent-version.ts";
import type { Conn } from "../../machines/machine-status.ts";
import type { MachineEntry } from "../../machines/machines-client.ts";
import { useHub, useHubPresence, useMachineViews, useNow, type MachineView } from "../../machines/use-machines.ts";
import { rememberedMachine } from "./use-chat-ai.ts";

/** What the choice reads of a machine. */
interface View {
	readonly entry: Pick<MachineEntry, "ref" | "lastSeenAt" | "agentVersion" | "workCredentials">;
	readonly conn: Conn;
	readonly state: { readonly info: Pick<MachineInfo, "agentVersion"> | null };
}

/** Where this device keeps the machine picked for the reply assistant, per user. */
function pickKey(selfId: number): string {
	return `chat:reply-machine:${selfId}`;
}

export function rememberedWorkMachine(selfId: number): string {
	try {
		return window.localStorage.getItem(pickKey(selfId)) ?? "";
	} catch {
		return "";
	}
}

function rememberWorkMachine(selfId: number, ref: string): void {
	try {
		window.localStorage.setItem(pickKey(selfId), ref);
	} catch {
		// Storage off: the pick lasts until the tab closes.
	}
}

export function eligibleMachines<T extends View>(views: readonly T[]): T[] {
	return views.filter((v) => v.entry.workCredentials === true);
}

function online(view: View): boolean {
	return view.conn.kind === "on" || view.conn.kind === "connecting" || view.conn.kind === "retrying";
}

/** The machine's tunelo runs reply analyses (known from the directory, or once the machine described itself). */
export function canAnalyze(view: View): boolean {
	const version = view.state.info?.agentVersion ?? view.entry.agentVersion;
	return versionAtLeast(version, AGENT_REPLY_ASSISTANT);
}

/** The machine to ask: a picked one (in order) that is eligible and online, else the newest online with a new enough tunelo, else the newest online. */
export function pickWorkMachine<T extends View>(views: readonly T[], picked: readonly string[]): T | null {
	const live = eligibleMachines(views).filter(online);
	for (const ref of picked) {
		const found = ref === "" ? undefined : live.find((v) => v.entry.ref === ref);
		if (found !== undefined) return found;
	}
	const newest = [...live].sort((a, b) => b.entry.lastSeenAt - a.entry.lastSeenAt);
	return newest.find(canAnalyze) ?? newest[0] ?? null;
}

/**
 * - loading: the machine list has not come yet;
 * - none: no eligible machine is online;
 * - outdated: the machine's tunelo predates reply analyses;
 * - connecting: the link is opening;
 * - ready: frames can go to it.
 */
export type WorkMachineStatus = "loading" | "none" | "outdated" | "connecting" | "ready";

export interface WorkMachine {
	readonly status: WorkMachineStatus;
	/** Eligible machines, for the picker. */
	readonly machines: readonly MachineView[];
	readonly target: MachineView | null;
	readonly pick: (ref: string) => void;
}

export function workMachineStatus(directoryLoading: boolean, target: View | null): WorkMachineStatus {
	if (target === null) return directoryLoading ? "loading" : "none";
	if (!canAnalyze(target)) return "outdated";
	return target.conn.kind === "on" && target.state.info !== null ? "ready" : "connecting";
}

/** `running`: the machine a run goes on, kept before any pick while it is online and eligible ("": none). */
export function useWorkMachine(selfId: number, running = ""): WorkMachine {
	const hub = useHub();
	useHubPresence(hub);
	const now = useNow();
	const views = useMachineViews(hub, now);
	const [picked, setPicked] = useState(() => rememberedWorkMachine(selfId));
	const target = pickWorkMachine(views, [running, picked, rememberedMachine(selfId)]);
	const pick = (ref: string) => {
		setPicked(ref);
		rememberWorkMachine(selfId, ref);
	};
	return { status: workMachineStatus(hub.directory().status === "loading", target), machines: eligibleMachines(views), target, pick };
}
