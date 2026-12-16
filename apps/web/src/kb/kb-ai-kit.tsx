// «Bộ AI» (ADR 0050): the user's Claude Code plugins with their latest
// version and how many proposals wait, the proposals still open (those a
// tunelo machine checked and left for the user, with each check step and
// Jev's answer, and those no machine checked yet), and each plugin's past
// versions, folded. Approving needs a machine's checks first; rejecting
// asks for a reason in a small dialog. After a decision the page reloads.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { DialogHead, Modal, useDomId } from "../messaging/ui/parts.tsx";
import { KbError, kbErrorKind, newOpId, type KbAiKitPlugin, type KbAiKitVersion, type KbErrorKind } from "./kb-api.ts";
import { aiKitCopy as k } from "./kb-ai-kit-copy.ts";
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

type Ready = { readonly plugins: readonly KbAiKitPlugin[]; readonly open: readonly KbAiKitVersion[] };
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
			const plugins = await api.aiKit();
			// Only plugins with something waiting are asked for their proposals.
			const histories = await Promise.all(plugins.filter((p) => p.pending > 0).map((p) => api.aiKitHistory(p.name)));
			return { plugins, open: openProposals(histories.flat()) };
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
										<Proposal key={v.id} version={v} onDecided={reload} />
									))}
								</ul>
							)}
						</section>
						<section className="kb-memory-group" aria-labelledby="kb-ai-kit-plugins">
							<h2 id="kb-ai-kit-plugins">{k.plugins}</h2>
							<ul className="kb-memory-list" aria-label={k.plugins}>
								{/* Keyed by the load too: a folded history read before a decision is asked again after it. */}
								{load.value.plugins.map((p) => (
									<PluginRow key={`${p.name}:${attempt}`} plugin={p} />
								))}
							</ul>
						</section>
					</>
				))}
		</div>
	);
}

function PluginRow({ plugin: p }: { plugin: KbAiKitPlugin }) {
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
				<PluginHistory name={p.name} />
			</div>
		</li>
	);
}

type HistoryLoad =
	| { readonly kind: "idle" }
	| { readonly kind: "loading" }
	| { readonly kind: "error"; readonly error: KbError }
	| { readonly kind: "done"; readonly versions: readonly KbAiKitVersion[] };

/** The plugin's decided versions, asked for the first time the fold opens. */
function PluginHistory({ name }: { name: string }) {
	const copy = useKbCopy();
	const { api } = useKb();
	const [load, setLoad] = useState<HistoryLoad>({ kind: "idle" });
	const fetchHistory = () => {
		setLoad({ kind: "loading" });
		api.aiKitHistory(name).then(
			(versions) => setLoad({ kind: "done", versions: decidedVersions(versions) }),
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
							</li>
						))}
					</ul>
				))}
		</details>
	);
}

function Proposal({ version: v, onDecided }: { version: KbAiKitVersion; onDecided: () => void }) {
	const copy = useKbCopy();
	const { api, status } = useKb();
	const { toasts } = useServices();
	const [busy, setBusy] = useState(false);
	const [rejecting, setRejecting] = useState(false);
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
			</span>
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
