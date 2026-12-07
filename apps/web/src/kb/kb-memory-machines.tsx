// «Máy đồng bộ trí nhớ» of «Trí nhớ AI»: each machine syncing the AI memory,
// what it last collected, rebuilt and tidied, which one holds the tidy-up
// turn, and its last failure in plain words. Loaded with the memory page and
// asked again only when the user retries.
import { useEffect, useState } from "react";
import { KbError, type KbMemorySyncMachine } from "./kb-api.ts";
import { useKb } from "./kb-data.ts";
import { nowSeconds, relativeTime } from "./kb-model.ts";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import type { KbCopy } from "./copy-vi.ts";
import { useKbCopy } from "./use-kb-copy.ts";

/** The names of the AI tools a machine syncs (product names, the same in every language). */
const TOOL_NAMES: Readonly<Record<string, string>> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" };

export function toolName(tool: string): string {
	return TOOL_NAMES[tool] ?? tool;
}

/** A machine's last failure in plain words; "" when its last stage went well. */
export function syncErrorText(code: string, copy: KbCopy): string {
	if (code === "") return "";
	return copy.memory.machineErrors[code] ?? copy.memory.machineErrorOther(code);
}

type Load = { readonly kind: "loading" } | { readonly kind: "error"; readonly error: KbError } | { readonly kind: "ready"; readonly machines: readonly KbMemorySyncMachine[] };

export function MemoryMachines() {
	const copy = useKbCopy();
	const m = copy.memory;
	const { api } = useKb();
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let live = true;
		api.memorySyncMachines().then(
			(machines) => live && setLoad({ kind: "ready", machines }),
			(err: unknown) => live && setLoad({ kind: "error", error: err instanceof KbError ? err : new KbError("other") }),
		);
		return () => {
			live = false;
		};
	}, [api, attempt]);
	const retry = () => setAttempt((n) => n + 1);
	return (
		<section className="kb-memory-group" aria-labelledby="kb-memory-machines">
			<h2 id="kb-memory-machines">{m.machines}</h2>
			<p className="muted">{m.machinesLede}</p>
			{load.kind === "loading" && <LoadingState onRetry={retry} />}
			{load.kind === "error" && <ErrorState error={load.error} onRetry={retry} />}
			{load.kind === "ready" &&
				(load.machines.length === 0 ? (
					<p className="muted" data-id="memory-sync-empty">
						{m.machinesEmpty}
					</p>
				) : (
					<ul className="kb-memory-list" aria-label={m.machines}>
						{load.machines.map((machine) => (
							<MachineRow key={machine.machine} machine={machine} copy={copy} />
						))}
					</ul>
				))}
		</section>
	);
}

function MachineRow({ machine: m, copy }: { machine: KbMemorySyncMachine; copy: KbCopy }) {
	const c = copy.memory;
	const now = nowSeconds();
	const stage = (name: string, at: number, count: string) => `${name}: ${at === 0 ? c.machineNever : `${relativeTime(at, now, copy)} · ${count}`}`;
	const error = syncErrorText(m.error, copy);
	return (
		<li className="kb-memory-row kb-sync-machine" data-machine={m.machine}>
			<div className="grow">
				<span className="kb-memory-title">
					{m.machine} {m.lease && <span className="kb-tag kb-sync-lease">{c.machineLease}</span>}
				</span>
				<span className="muted kb-memory-meta">{m.tools.length === 0 ? c.machineNoTools : m.tools.map(toolName).join(", ")}</span>
				<span className="kb-memory-meta">
					{stage(c.machineHarvest, m.harvestedAt, c.machineHarvested(m.harvested))}
					{" · "}
					{stage(c.machineRender, m.renderedAt, c.machineRendered(m.rendered))}
					{" · "}
					{stage(c.machineConsolidate, m.consolidatedAt, c.machineChanges(m.changes))}
				</span>
				{m.seenAt !== 0 && <span className="muted kb-memory-meta">{c.machineSeen(relativeTime(m.seenAt, now, copy))}</span>}
				{error !== "" && (
					<span className="kb-sync-error" role="status">
						{error}
					</span>
				)}
			</div>
		</li>
	);
}
