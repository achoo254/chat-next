// The machine a chat's «Hỏi AI» panel uses, for the parts of the chat's info that set something on it (its repo, its
// own access): the one the owner picked last, or the first that is on. The link is given only when it is on and its
// tunelo is at least `min`, so a part never asks a machine for what it does not keep.
import type { MachineInfo } from "@achoo254/chat-proto/remote/remote";
import type { MachineLink } from "../../machines/link/machine-link.ts";
import { type MachineView, useHub, useHubPresence, useMachineViews, useNow } from "../../machines/use-machines.ts";
import { versionAtLeast } from "../../machines/agent-version.ts";
import { useServices } from "../data/services.tsx";
import { pickTarget, rememberedMachine } from "./use-chat-ai.ts";

export interface ChatMachine {
	readonly target: MachineView | null;
	readonly info: MachineInfo | null;
	/** The machine's tunelo is known to be older than `min`. */
	readonly outdated: boolean;
	readonly link: MachineLink | null;
}

export function useChatMachine(min: readonly [number, number, number]): ChatMachine {
	const { self } = useServices();
	const hub = useHub();
	useHubPresence(hub);
	const views = useMachineViews(hub, useNow());
	const ref = pickTarget(views, rememberedMachine(self.id));
	const target = views.find((v) => v.entry.ref === ref) ?? null;
	const info = target?.state.info ?? null;
	const supported = info !== null && versionAtLeast(info.agentVersion, min);
	return { target, info, outdated: info !== null && !supported, link: target !== null && target.conn.kind === "on" && supported ? target.link : null };
}
