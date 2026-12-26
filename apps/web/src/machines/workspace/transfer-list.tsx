// The files on their way (transfers.ts), one row each: how far it is, a
// button that stops it, and for an upload whose name is taken the choice to
// replace what is there. Under the Explorer's tree, and in the drawer for the
// file it shows.
import { useSyncExternalStore } from "react";
import { baseName, parentOf } from "./explorer/tree-model.ts";
import type { PanelCopy } from "./panel-copy-vi.ts";
import { PanelIcon } from "./panel-icons.tsx";
import type { Transfer, Transfers } from "./transfers.ts";
import { usePanelCopy } from "./use-panel-copy.ts";
import { formatSize } from "./viewer/format.ts";

interface TransferListProps {
	transfers: Transfers;
	/** Only the downloads of this file. */
	of?: string;
	errorText: (err: unknown) => string;
}

function stateText(p: PanelCopy, t: Transfer, errorText: (err: unknown) => string): string {
	switch (t.state.kind) {
		case "waiting":
			return p.files.waiting;
		case "moving":
			return t.size === 0 ? p.loading : `${Math.floor((t.state.bytes / t.size) * 100)}% · ${formatSize(t.size, p.units)}`;
		case "taken":
			return p.files.taken;
		case "done":
			return t.direction === "up" ? p.files.sent : p.files.received;
		case "too-large":
			return p.errors.fileTooLarge("");
		case "failed":
			return errorText(t.state.error);
	}
}

export function TransferList({ transfers, of, errorText }: TransferListProps) {
	const p = usePanelCopy();
	const all = useSyncExternalStore(transfers.list.subscribe, transfers.list.get);
	const shown = of === undefined ? all : all.filter((t) => t.direction === "down" && t.path === of);
	if (shown.length === 0) return null;
	return (
		<ul className="ws-transfers" aria-label={p.files.transfers} data-id="workspace-transfers">
			{shown.map((t) => {
				const name = baseName(t.path);
				const { kind } = t.state;
				const going = kind === "waiting" || kind === "moving";
				const bad = kind === "failed" || kind === "too-large";
				const dismiss = going ? p.files.stop(name) : p.files.dismiss(name);
				return (
					<li key={t.id} className={`ws-transfer ${kind}`}>
						<PanelIcon name={kind === "done" ? "check" : t.direction === "up" ? "upload" : "download"} small />
						<div className="ws-transfer-text">
							<span className="ws-transfer-name" title={t.path}>
								<span className="ws-name">{name}</span>
								{parentOf(t.path) !== "" && <span className="ws-dir">{parentOf(t.path)}</span>}
							</span>
							<span className={bad ? "mx-error" : "muted"} role={bad || kind === "taken" ? "alert" : undefined}>
								{stateText(p, t, errorText)}
							</span>
							{t.state.kind === "moving" && <progress aria-label={name} max={Math.max(1, t.size)} value={t.state.bytes} />}
						</div>
						{kind === "taken" && (
							<button type="button" className="btn btn-sm" onClick={() => transfers.replace(t.id)}>
								{p.files.replace}
							</button>
						)}
						{kind !== "done" && (
							<button type="button" className="icon-btn ws-act" aria-label={dismiss} title={dismiss} onClick={() => transfers.dismiss(t.id)}>
								<PanelIcon name="x" small />
							</button>
						)}
					</li>
				);
			})}
		</ul>
	);
}
