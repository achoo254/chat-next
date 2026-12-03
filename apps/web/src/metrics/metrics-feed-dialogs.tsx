// Dialogs of the file, webhook and manual sources: the kept versions of a
// file (upload, read now, «Xem gốc»), the original of a value read from a
// file with its cells shaded, a webhook's URL (change it, requests
// refused), and a manual source's notes with the entry log.
import { useId, useState } from "react";
import { DialogHead, Modal } from "../messaging/ui/parts.tsx";
import { SheetGrid, UploadVersion, WebhookUrl } from "./add-feed-steps.tsx";
import type { Source } from "./metrics-api.ts";
import { useBoard, useLoad } from "./metrics-data.ts";
import { formatDay, formatValue, parseDay, todayInSaigon, valuePeriodLabel } from "./metrics-model.ts";

/** The number of versions a file source keeps (package metrics MaxFileVersions). */
const KEPT_VERSIONS = 10;

function when(ms: number, locale: string): string {
	return new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Ho_Chi_Minh" }).format(
		new Date(ms),
	);
}

export function VersionsDialog({ source, onClose }: { source: Source; onClose: () => void }) {
	const { api, copy, locale, toast, errorText, reloadSources } = useBoard();
	const id = useId();
	const [load, reload] = useLoad(`versions:${source.id}`, () => api.fileVersions(source.id));
	const [busy, setBusy] = useState(0);
	const [viewing, setViewing] = useState(0);
	const read = (versionId: number) => {
		setBusy(versionId);
		api.readFileVersion(source.id, versionId).then(
			() => {
				setBusy(0);
				reload();
				reloadSources();
			},
			(err: unknown) => {
				setBusy(0);
				toast(errorText(err));
			},
		);
	};
	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={copy.feeds.versionsTitle(source.name)} onClose={onClose} />
			<div className="dlg-body stack">
				<div className="mb-acts">
					<UploadVersion
						api={api}
						sourceId={source.id}
						primary
						onDone={() => {
							reload();
							reloadSources();
						}}
					/>
					<span className="mb-muted mb-small">{copy.feeds.keep(KEPT_VERSIONS)}</span>
				</div>
				{load.kind === "loading" && <p className="mb-muted">{copy.loading}</p>}
				{load.kind === "error" && <p className="mb-small bad">{errorText(load.error)}</p>}
				{load.kind === "ready" && load.data.length === 0 && <p className="mb-muted">{copy.feeds.noVersion}</p>}
				{load.kind === "ready" && load.data.length > 0 && (
					<ul className="mb-list">
						{load.data.map((v) => (
							<li key={v.id} className="mb-list-item">
								<div className="mb-grow">
									<b>{v.fileName}</b>
									<div className="mb-muted mb-small">
										{when(v.uploadedAt, locale)} · {v.status === null ? copy.feeds.notRead : (copy.feeds.statuses[v.status] ?? v.status)}
										{v.missing.length > 0 && <span className="bad"> · {copy.feeds.missing(v.missing.join(", "))}</span>}
									</div>
								</div>
								<button type="button" className="mb-link" onClick={() => setViewing(v.id)}>
									{copy.feeds.view}
								</button>
								<button type="button" className="btn btn-sm" onClick={() => read(v.id)} aria-busy={busy === v.id} disabled={busy !== 0}>
									{copy.feeds.readNow}
								</button>
							</li>
						))}
					</ul>
				)}
			</div>
			{viewing !== 0 && <FileViewDialog sourceId={source.id} rawItemId={0} versionId={viewing} onClose={() => setViewing(0)} />}
		</Modal>
	);
}

/** «Xem gốc» of a file: the version an item was read from (or a version) with the cells read shaded. */
export function FileViewDialog({ sourceId, rawItemId, versionId, onClose }: { sourceId: number; rawItemId: number; versionId: number; onClose: () => void }) {
	const { api, copy, locale, errorText } = useBoard();
	const id = useId();
	const [sheet, setSheet] = useState("");
	const [load] = useLoad(`file-view:${sourceId}:${rawItemId}:${versionId}:${sheet}`, () => api.fileView(sourceId, rawItemId, versionId, sheet));
	const title = load.kind === "ready" ? load.data.fileName : copy.feeds.view;
	return (
		<Modal labelledBy={id} onClose={onClose} className="large">
			<DialogHead id={id} title={copy.feeds.viewTitle(title)} onClose={onClose} />
			<div className="dlg-body stack">
				{load.kind === "loading" && <p className="mb-muted">{copy.loading}</p>}
				{load.kind === "error" && <p className="mb-small bad">{errorText(load.error)}</p>}
				{load.kind === "ready" && (
					<>
						<div className="mb-acts">
							<span className="mb-muted mb-small">{when(load.data.uploadedAt, locale)}</span>
							{load.data.sheets.length > 1 && (
								<select className="mb-select" aria-label={copy.feeds.sheet} value={load.data.sheet} onChange={(e) => setSheet(e.target.value)}>
									{load.data.sheets.map((s) => (
										<option key={s} value={s}>
											{s}
										</option>
									))}
								</select>
							)}
							<span className="mb-muted mb-small">{copy.feeds.viewNote}</span>
						</div>
						<SheetGrid view={load.data} marked={new Set(load.data.highlight)} headerRow={0} />
					</>
				)}
			</div>
		</Modal>
	);
}

export function WebhookDialog({ source, onClose }: { source: Source; onClose: () => void }) {
	const { api, copy, locale, toast, errorText, reloadSources } = useBoard();
	const id = useId();
	const [rotations, setRotations] = useState(0);
	const [hook] = useLoad(`webhook:${source.id}:${rotations}`, () => api.webhook(source.id));
	const [dead] = useLoad(`dead:${source.id}`, () => api.deadLetters(source.id));
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const rotate = () => {
		setBusy(true);
		api.rotateWebhook(source.id).then(
			() => {
				setBusy(false);
				setConfirming(false);
				setRotations((n) => n + 1);
				reloadSources();
				toast(copy.feeds.rotated);
			},
			(err: unknown) => {
				setBusy(false);
				toast(errorText(err));
			},
		);
	};
	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={copy.feeds.webhookTitle(source.name)} onClose={onClose} />
			<div className="dlg-body stack">
				{hook.kind === "loading" && <p className="mb-muted">{copy.loading}</p>}
				{hook.kind === "error" && <p className="mb-small bad">{errorText(hook.error)}</p>}
				{hook.kind === "ready" && <WebhookUrl url={hook.data.url} />}
				{!confirming ? (
					<div className="mb-acts">
						<button type="button" className="btn btn-sm" onClick={() => setConfirming(true)}>
							{copy.feeds.rotate}
						</button>
					</div>
				) : (
					<div className="note" role="alertdialog" aria-label={copy.feeds.rotateTitle}>
						<b>{copy.feeds.rotateTitle}</b>
						<p className="mb-small">{copy.feeds.rotateBody}</p>
						<div className="mb-acts">
							<button type="button" className="btn btn-sm" onClick={() => setConfirming(false)}>
								{copy.cancel}
							</button>
							<button type="button" className="btn btn-sm btn-danger" onClick={rotate} aria-busy={busy}>
								{copy.feeds.rotateConfirm}
							</button>
						</div>
					</div>
				)}
				<h3 className="mb-small">{copy.feeds.deadLetters}</h3>
				{dead.kind === "ready" && dead.data.length === 0 && <p className="mb-muted mb-small">{copy.feeds.deadEmpty}</p>}
				{dead.kind === "ready" && dead.data.length > 0 && (
					<ul className="mb-list">
						{dead.data.map((d) => (
							<li key={d.id} className="mb-list-item mb-dead">
								<div className="mb-grow">
									<b>
										{when(d.receivedAt, locale)} · {copy.feeds.deadReasons[d.reason] ?? d.reason} ({d.status})
									</b>
									{d.detail !== "" && <div className="mb-muted mb-small">{d.detail}</div>}
									<pre className="mb-code">
										{d.body.slice(0, 600)}
										{d.truncated || d.body.length > 600 ? ` ${copy.feeds.truncated}` : ""}
									</pre>
								</div>
							</li>
						))}
					</ul>
				)}
			</div>
		</Modal>
	);
}

export function NotesDialog({ source, onClose }: { source: Source; onClose: () => void }) {
	const { api, board, copy, locale, metrics, toast, errorText } = useBoard();
	const id = useId();
	const [changes, setChanges] = useState(0);
	const [notes] = useLoad(`notes:${board.id}:${changes}`, () => api.notes(board.id));
	const [log] = useLoad(`entries:${board.id}:${changes}`, () => api.entries(board.id));
	const [metricId, setMetricId] = useState(0);
	const [date, setDate] = useState(formatDay(todayInSaigon(new Date())));
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const metricName = (mid: number): string => metrics.find((m) => m.id === mid)?.settings.name ?? "";
	/** A note's or a log entry's period: in words for a week, month or quarter metric, else its date. */
	const periodOf = (mid: number, start: string): string => {
		const period = metrics.find((m) => m.id === mid)?.settings.period;
		const day = parseDay(start);
		return (period === undefined || day === null ? null : valuePeriodLabel(copy.period, period, day)) ?? start;
	};
	const done = () => {
		setBusy(false);
		setChanges((n) => n + 1);
	};
	const fail = (err: unknown) => {
		setBusy(false);
		toast(errorText(err));
	};
	const add = () => {
		if (text.trim() === "" || busy) return;
		setBusy(true);
		api.addNote(source.id, metricId, date, text).then(() => {
			setText("");
			toast(copy.feeds.noteAdded);
			done();
		}, fail);
	};
	const remove = (noteId: number) => {
		setBusy(true);
		api.deleteNote(noteId).then(done, fail);
	};
	const mine = (sourceId: number) => sourceId === source.id;
	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={copy.feeds.notesTitle(source.name)} onClose={onClose} />
			<div className="dlg-body stack">
				<p className="mb-muted mb-small">{copy.feeds.noteHint}</p>
				<div className="mb-form-grid">
					<label className="mb-field">
						<span>{copy.feeds.noteMetric}</span>
						<select value={metricId} onChange={(e) => setMetricId(Number(e.target.value))}>
							<option value={0}>{copy.feeds.noteNoMetric}</option>
							{metrics.map((m) => (
								<option key={m.id} value={m.id}>
									{m.settings.name}
								</option>
							))}
						</select>
					</label>
					<label className="mb-field">
						<span>{copy.feeds.noteDate}</span>
						<input type="date" value={date} required onChange={(e) => setDate(e.target.value)} />
					</label>
				</div>
				<label className="mb-field">
					<span>{copy.feeds.noteText}</span>
					<textarea className="mb-textarea" rows={3} maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} />
				</label>
				<div className="mb-acts">
					<button type="button" className="btn btn-primary btn-sm" disabled={text.trim() === "" || date === ""} onClick={add} aria-busy={busy}>
						{copy.feeds.addNote}
					</button>
				</div>
				<h3 className="mb-small">{copy.feeds.notes}</h3>
				{notes.kind === "ready" && notes.data.filter((n) => mine(n.sourceId)).length === 0 && <p className="mb-muted mb-small">{copy.feeds.notesEmpty}</p>}
				{notes.kind === "ready" && (
					<ul className="mb-list">
						{notes.data
							.filter((n) => mine(n.sourceId))
							.map((n) => (
								<li key={n.id} className="mb-list-item">
									<div className="mb-grow">
										<b>
											{periodOf(n.metricId, n.periodStart)}
											{n.metricId !== 0 && ` · ${metricName(n.metricId)}`}
										</b>
										<div className="mb-small">{n.text}</div>
									</div>
									<button type="button" className="mb-link" onClick={() => remove(n.id)} disabled={busy}>
										{copy.feeds.deleteNote}
									</button>
								</li>
							))}
					</ul>
				)}
				<h3 className="mb-small">{copy.feeds.log}</h3>
				{log.kind === "ready" && log.data.filter((e) => mine(e.sourceId)).length === 0 && <p className="mb-muted mb-small">{copy.feeds.logEmpty}</p>}
				{log.kind === "ready" && (
					<ul className="mb-list">
						{log.data
							.filter((e) => mine(e.sourceId))
							.map((e) => (
								<li key={e.id} className="mb-list-item mb-small">
									<span className="mb-muted">{when(e.at, locale)}</span>
									<span className="mb-grow">
										{e.kind === "value" ? copy.feeds.logKinds.value(formatValue(e.value, "", locale)) : copy.feeds.logKinds[e.kind]()}
										{` · ${periodOf(e.metricId, e.periodStart)}`}
										{e.metricId !== 0 && ` · ${metricName(e.metricId)}`}
									</span>
								</li>
							))}
					</ul>
				)}
			</div>
		</Modal>
	);
}
