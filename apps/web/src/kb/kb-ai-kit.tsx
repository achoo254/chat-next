// «Bộ AI» (ADR 0050): the user's Claude Code plugins with their latest
// version and how many proposals wait, the proposals still open (those a
// tunelo machine checked and left for the user, with each check step and
// Jev's answer, and those no machine checked yet), and each plugin's past
// versions, folded, each with its files, the change from the version it was
// made from, and a rollback to it; then what each machine runs. Approving
// needs a machine's checks first; rejecting asks for a reason and a rollback
// for a confirmation in a small dialog. After either the page reloads.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { DialogHead, Modal, useDomId } from "../messaging/ui/parts.tsx";
import { KbError, kbErrorKind, newOpId, type KbAiKitPlugin, type KbAiKitVersion, type KbErrorKind } from "./kb-api.ts";
import { aiKitCopy as k } from "./kb-ai-kit-copy.ts";
import { KitFilesDialog } from "./kb-ai-kit-files-dialog.tsx";
import { KitMachineTable } from "./kb-ai-kit-machine-table.tsx";
import { machineView, type MachineView } from "./kb-ai-kit-machines.ts";
import { checkRows, decidedVersions, jevView, openProposals, percent, proposalState, scanFindings } from "./kb-ai-kit-model.ts";
import { useKb } from "./kb-data.ts";
import { errorText } from "./kb-errors.ts";
import { nowSeconds, relativeTime } from "./kb-model.ts";
import { PageHead } from "./kb-page-head.tsx";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import type { KbCopy } from "./copy-vi.ts";
import { useKbCopy } from "./use-kb-copy.ts";

/** At most this many past versions show under a plugin. */
const HISTORY_SHOWN = 10;

type Ready = {
	readonly plugins: readonly KbAiKitPlugin[];
	readonly open: readonly KbAiKitVersion[];
	/** Every version of the plugins with proposals, to find the version a proposal was made from. */
	readonly known: readonly KbAiKitVersion[];
	readonly machines: readonly MachineView[];
};

/** Which files to show: one version alone, or against an older one. */
type Shown = { readonly id: number; readonly againstId: number | null };

/** The id of `name`'s approved `version` among `versions`; null when it is not there (a new plugin's proposal). */
function versionId(versions: readonly KbAiKitVersion[], name: string, version: string): number | null {
	if (version === "") return null;
	return versions.find((v) => v.name === name && v.version === version)?.id ?? null;
}
type Load = { readonly kind: "loading" } | { readonly kind: "error"; readonly error: KbError } | { readonly kind: "ready"; readonly value: Ready };

function asKbError(err: unknown): KbError {
	return err instanceof KbError ? err : new KbError("other");
}

/** A failed decision in words: the two refusals of a proposal say what happened, anything else as every Knowledge action does. */
function decisionError(kind: KbErrorKind, copy: KbCopy): string {
	if (kind === "kit_not_pending") return k.notPending;
	if (kind === "kit_changed") return k.changed;
	return errorText(kind, copy);
}

export function AiKitPage() {
	const { api } = useKb();
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let live = true;
		(async (): Promise<Ready> => {
			const [plugins, machines] = await Promise.all([api.aiKit(), api.aiKitMachines()]);
			// Only plugins with something waiting are asked for their proposals.
			const histories = await Promise.all(plugins.filter((p) => p.pending > 0).map((p) => api.aiKitHistory(p.name)));
			const known = histories.flat();
			return { plugins, open: openProposals(known), known, machines: machines.map((m) => machineView(m, plugins)) };
		})().then(
			(value) => live && setLoad({ kind: "ready", value }),
			(err: unknown) => live && setLoad((now) => (now.kind === "ready" ? now : { kind: "error", error: asKbError(err) })),
		);
		return () => {
			live = false;
		};
	}, [api, attempt]);
	const reload = () => setAttempt((n) => n + 1);
	return (
		<div className="kb-page kb-ai-kit">
			<PageHead title={k.title} lede={k.lede} />
			{load.kind === "loading" && <LoadingState onRetry={reload} />}
			{load.kind === "error" && <ErrorState error={load.error} onRetry={reload} />}
			{load.kind === "ready" &&
				(load.value.plugins.length === 0 ? (
					<p className="muted" data-id="ai-kit-empty">
						{k.empty}
					</p>
				) : (
					<>
						<section className="kb-memory-group" aria-labelledby="kb-ai-kit-queue">
							<h2 id="kb-ai-kit-queue">{k.queue}</h2>
							{load.value.open.length === 0 ? (
								<p className="muted">{k.queueEmpty}</p>
							) : (
								<ul className="kb-kit-queue" aria-label={k.queue}>
									{load.value.open.map((v) => (
										<Proposal key={v.id} version={v} baseId={versionId(load.value.known, v.name, v.baseVersion)} onDecided={reload} />
									))}
								</ul>
							)}
						</section>
						<section className="kb-memory-group" aria-labelledby="kb-ai-kit-plugins">
							<h2 id="kb-ai-kit-plugins">{k.plugins}</h2>
							<ul className="kb-memory-list" aria-label={k.plugins}>
								{/* Keyed by the load too: a folded history read before a decision is asked again after it. */}
								{load.value.plugins.map((p) => (
									<PluginRow key={`${p.name}:${attempt}`} plugin={p} onRolledBack={reload} />
								))}
							</ul>
						</section>
						<section className="kb-memory-group" aria-labelledby="kb-ai-kit-machines">
							<h2 id="kb-ai-kit-machines">{k.machines}</h2>
							<KitMachineTable machines={load.value.machines} plugins={load.value.plugins} />
						</section>
					</>
				))}
		</div>
	);
}

function PluginRow({ plugin: p, onRolledBack }: { plugin: KbAiKitPlugin; onRolledBack: () => void }) {
	const copy = useKbCopy();
	const latest = p.latestVersion === "" ? k.neverApproved : k.latest(p.latestVersion, p.latestStatus === "published");
	return (
		<li className="kb-memory-row" data-plugin={p.name}>
			<div className="grow">
				<span className="kb-memory-title">
					{p.name} <span className="kb-tag">{p.scope === "repo" ? k.scopeRepo(p.repo) : k.scopeGlobal}</span>
					{p.deleted && <span className="kb-tag">{k.deleted}</span>}
					{p.pending > 0 && <span className="kb-tag kb-chip-warn">{k.pending(p.pending)}</span>}
				</span>
				{p.description !== "" && <p className="kb-memory-summary">{p.description}</p>}
				<span className="muted kb-memory-meta">
					{latest} · {relativeTime(p.updatedAt, nowSeconds(), copy)}
				</span>
				<PluginHistory plugin={p} onRolledBack={onRolledBack} />
			</div>
		</li>
	);
}

type HistoryLoad =
	| { readonly kind: "idle" }
	| { readonly kind: "loading" }
	| { readonly kind: "error"; readonly error: KbError }
	| { readonly kind: "done"; readonly versions: readonly KbAiKitVersion[]; readonly all: readonly KbAiKitVersion[] };

/** The plugin's decided versions, asked for the first time the fold opens; each opens its files, its change, or a rollback to it. */
function PluginHistory({ plugin, onRolledBack }: { plugin: KbAiKitPlugin; onRolledBack: () => void }) {
	const copy = useKbCopy();
	const { api, status } = useKb();
	const name = plugin.name;
	const [load, setLoad] = useState<HistoryLoad>({ kind: "idle" });
	const [shown, setShown] = useState<Shown | null>(null);
	const [rollbackTo, setRollbackTo] = useState("");
	const fetchHistory = () => {
		setLoad({ kind: "loading" });
		api.aiKitHistory(name).then(
			(versions) => setLoad({ kind: "done", versions: decidedVersions(versions), all: versions }),
			(err: unknown) => setLoad({ kind: "error", error: asKbError(err) }),
		);
	};
	const now = nowSeconds();
	return (
		<details
			className="kb-kit-history"
			onToggle={(event) => {
				if (event.currentTarget.open && load.kind === "idle") fetchHistory();
			}}
		>
			<summary>{k.history}</summary>
			{load.kind === "loading" && <LoadingState />}
			{load.kind === "error" && <ErrorState error={load.error} onRetry={fetchHistory} />}
			{load.kind === "done" &&
				(load.versions.length === 0 ? (
					<p className="muted">{k.historyEmpty}</p>
				) : (
					<ul className="kb-kit-versions">
						{load.versions.slice(0, HISTORY_SHOWN).map((v) => (
							<li key={v.id} className="kb-memory-meta">
								<strong>{v.version === "" ? k.noVersion : v.version}</strong> · {k.status[v.status] ?? v.status}
								{v.decision !== "" && ` · ${k.decidedBy(k.decision[v.decision] ?? v.decision)}`} · {relativeTime(v.decidedAt || v.proposedAt, now, copy)}
								{v.summary !== "" && <span className="muted"> · {v.summary}</span>}
								{v.status === "rejected" && v.reason !== "" && <span className="kb-sync-error"> · {v.reason}</span>}
								<span className="kb-kit-row-actions">
									<button type="button" className="btn btn-sm" onClick={() => setShown({ id: v.id, againstId: null })}>
										{k.viewFiles}
									</button>
									{versionId(load.all, name, v.baseVersion) !== null && (
										<button type="button" className="btn btn-sm" onClick={() => setShown({ id: v.id, againstId: versionId(load.all, name, v.baseVersion) })}>
											{k.compare}
										</button>
									)}
									{status.writable && !plugin.deleted && (v.status === "approved" || v.status === "published") && v.version !== plugin.latestVersion && (
										<button type="button" className="btn btn-sm" onClick={() => setRollbackTo(v.version)}>
											{k.rollback}
										</button>
									)}
								</span>
							</li>
						))}
					</ul>
				))}
			{shown !== null && <KitFilesDialog id={shown.id} againstId={shown.againstId} onClose={() => setShown(null)} />}
			{rollbackTo !== "" && (
				<RollbackDialog name={name} version={rollbackTo} latest={plugin.latestVersion} onDone={onRolledBack} onClose={() => setRollbackTo("")} />
			)}
		</details>
	);
}

/** Size S: one sentence and a confirmation. One op id for the dialog, so a retry is the same rollback. */
function RollbackDialog({ name, version, latest, onDone, onClose }: { name: string; version: string; latest: string; onDone: () => void; onClose: () => void }) {
	const copy = useKbCopy();
	const { api } = useKb();
	const { toasts } = useServices();
	const id = useDomId("kb-kit-rollback");
	const [busy, setBusy] = useState(false);
	const [opId] = useState(newOpId);
	const confirm = () => {
		if (busy) return;
		setBusy(true);
		api.rollbackAiKit(name, version, opId).then(
			(done) => {
				toasts.show(k.rolledBack(done.version));
				onClose();
				onDone();
			},
			(err: unknown) => {
				setBusy(false);
				toasts.show(errorText(kbErrorKind(err), copy));
			},
		);
	};
	return (
		<Modal labelledBy={id} onClose={onClose} className="narrow">
			<DialogHead id={id} title={k.rollbackTitle(name, version)} onClose={onClose} />
			<div className="dlg-body stack">
				<p className="dlg-lede">{k.rollbackLede(version, latest)}</p>
			</div>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onClose}>
					{copy.common.cancel}
				</button>
				<button type="button" className="btn btn-primary" aria-busy={busy} disabled={busy} onClick={confirm}>
					{k.rollback}
				</button>
			</div>
		</Modal>
	);
}

function Proposal({ version: v, baseId, onDecided }: { version: KbAiKitVersion; baseId: number | null; onDecided: () => void }) {
	const copy = useKbCopy();
	const { api, status } = useKb();
	const { toasts } = useServices();
	const [busy, setBusy] = useState(false);
	const [rejecting, setRejecting] = useState(false);
	const [viewing, setViewing] = useState(false);
	const waiting = proposalState(v) === "waiting_owner";
	const failed = (err: unknown) => {
		const kind = kbErrorKind(err);
		toasts.show(decisionError(kind, copy));
		// The proposal moved on elsewhere: show where it stands now.
		if (kind === "kit_not_pending" || kind === "kit_changed") onDecided();
	};
	const approve = () => {
		if (busy) return;
		setBusy(true);
		api.decideAiKit(v.id, true, "", newOpId()).then(
			(done) => {
				setBusy(false);
				toasts.show(k.approved(done.version));
				onDecided();
			},
			(err: unknown) => {
				setBusy(false);
				failed(err);
			},
		);
	};
	return (
		<li className="kb-kit-card" data-proposal={v.id}>
			<div className="kb-kit-card-head">
				<span className="kb-memory-title">{v.name}</span>
				<span className="kb-tag">{k.proposal(v.baseVersion, v.bump)}</span>
				<span className={`kb-tag ${waiting ? "kb-chip-warn" : ""}`}>{waiting ? k.waitingOwner : k.waitingMachine}</span>
			</div>
			<p className="kb-kit-summary">{v.summary}</p>
			<span className="muted kb-memory-meta">
				{k.proposedBy(v.proposedBy, relativeTime(v.proposedAt, nowSeconds(), copy))} · {k.files(v.files)}
				{v.reviewedBy !== "" && ` · ${k.checkedBy(v.reviewedBy)}`}
				<button type="button" className="btn btn-sm kb-kit-inline" onClick={() => setViewing(true)}>
					{baseId === null ? k.viewFiles : k.viewChanges}
				</button>
			</span>
			{viewing && <KitFilesDialog id={v.id} againstId={baseId} onClose={() => setViewing(false)} />}
			{waiting && (
				<>
					<Checks report={v.checkReport} />
					<Jev jev={v.jev} />
					{status.writable && (
						<div className="kb-kit-actions">
							<button type="button" className="btn" disabled={busy} onClick={() => setRejecting(true)}>
								{k.reject}
							</button>
							<button type="button" className="btn btn-primary" aria-busy={busy} disabled={busy} onClick={approve}>
								{k.approve}
							</button>
						</div>
					)}
				</>
			)}
			{rejecting && (
				<RejectDialog
					onReject={(reason, opId) =>
						api.decideAiKit(v.id, false, reason, opId).then(() => {
							toasts.show(k.rejected);
							onDecided();
						})
					}
					onFailed={failed}
					onClose={() => setRejecting(false)}
				/>
			)}
		</li>
	);
}

function Checks({ report }: { report: KbAiKitVersion["checkReport"] }) {
	const findings = scanFindings(report);
	return (
		<div className="kb-kit-checks">
			<h3>{k.checks}</h3>
			<ul>
				{checkRows(report).map((row) => {
					const extra: string[] = [];
					if (row.step === "scripts" && row.count > 0) extra.push(k.scriptsChecked(row.count));
					if (row.step === "scan" && row.count > 0) extra.push(k.binaryFiles(row.count));
					const details =
						row.step === "scan" ? findings.map((f) => `${k.findings[f.kind] ?? f.kind} ở ${f.path}`) : row.details;
					return (
						<li key={row.step} data-step={row.step} data-state={row.state}>
							<span className="kb-kit-step">{k.steps[row.step]}</span>
							<span className={`kb-kit-state kb-kit-${row.state}`}>{k.states[row.state]}</span>
							{[...extra, ...details].length > 0 && <span className="muted kb-memory-meta">{[...extra, ...details].join("; ")}</span>}
						</li>
					);
				})}
			</ul>
		</div>
	);
}

function Jev({ jev }: { jev: KbAiKitVersion["jev"] }) {
	const view = jevView(jev);
	if (view === null) return <p className="muted kb-memory-meta">{k.noJev}</p>;
	const proposal = k.jevProposal(view.proposal);
	return (
		<div className="kb-kit-checks">
			<h3>
				{k.jev}
				{view.verdict !== "" && <span className="kb-tag">{k.jevVerdict(view.verdict)}</span>}
				{view.confidence !== null && <span className="muted kb-memory-meta"> {k.jevConfidence(percent(view.confidence))}</span>}
			</h3>
			{!view.asked && <p className="muted kb-memory-meta">{k.jevNotAsked}</p>}
			{proposal !== "" && <p className="kb-memory-meta">{proposal}</p>}
			{view.options.length > 0 && (
				<ul>
					{view.options.map((o, i) => (
						<li key={i} data-chosen={o.chosen || undefined}>
							<span className="kb-kit-step">{o.label}</span>
							{o.probability !== null && <span className="kb-kit-state">{percent(o.probability)}</span>}
							{o.chosen && <span className="kb-tag">{k.jevChosen}</span>}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

/** Size S (one field) per the workspace's modal rules; the reason is required. One op id for the dialog, so a retry is the same decision. */
function RejectDialog({
	onReject,
	onFailed,
	onClose,
}: {
	onReject: (reason: string, opId: string) => Promise<void>;
	onFailed: (err: unknown) => void;
	onClose: () => void;
}) {
	const copy = useKbCopy();
	const id = useDomId("kb-kit-reject");
	const [reason, setReason] = useState("");
	const [busy, setBusy] = useState(false);
	const [opId] = useState(newOpId);
	const field = useRef<HTMLTextAreaElement>(null);
	// The one field takes the focus when the dialog opens.
	useEffect(() => field.current?.focus(), []);
	const trimmed = reason.trim();
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (busy || trimmed === "") return;
		setBusy(true);
		onReject(trimmed, opId).then(onClose, (err: unknown) => {
			setBusy(false);
			onFailed(err);
			const kind = kbErrorKind(err);
			if (kind === "kit_not_pending" || kind === "kit_changed") onClose();
		});
	};
	return (
		<Modal labelledBy={id} onClose={onClose} className="narrow">
			<form onSubmit={submit}>
				<DialogHead id={id} title={k.rejectTitle} onClose={onClose} />
				<div className="dlg-body stack">
					<p className="dlg-lede">{k.rejectLede}</p>
					<div className="field">
						<label htmlFor={`${id}-reason`}>{k.rejectReason}</label>
						<textarea
							id={`${id}-reason`}
							className="input"
							rows={3}
							maxLength={1000}
							ref={field}
							required
							value={reason}
							onChange={(event) => setReason(event.target.value)}
						/>
					</div>
				</div>
				<div className="dlg-foot">
					<button type="button" className="btn" onClick={onClose}>
						{copy.common.cancel}
					</button>
					<button type="submit" className="btn btn-danger" aria-busy={busy} disabled={busy || trimmed === ""}>
						{k.reject}
					</button>
				</div>
			</form>
		</Modal>
	);
}
