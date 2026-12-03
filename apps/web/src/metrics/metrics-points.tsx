// Số liệu: every stored value of the board, the latest period first, with
// filters (not read, sources differ, edited by hand) and one source; «Xem
// gốc» opens the exact message, «Sửa» types a new value (logged), «Nhập
// tay» types one for an empty period. Messages a template did not read are
// listed under «Không đọc được» with the labels they lacked.
import { useId, useState } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { DialogHead, Modal } from "../messaging/ui/parts.tsx";
import { navigate, paths } from "../router.tsx";
import type { Point, RawItem } from "./metrics-api.ts";
import { sourceName, useBoard, useLoad } from "./metrics-data.ts";
import { FileViewDialog } from "./metrics-feed-dialogs.tsx";
import { formatDay, formatValue, parseDay, todayInSaigon, typedDecimal, valuePeriodLabel } from "./metrics-model.ts";

type Filter = "all" | "unmatched" | "conflicts" | "manual";

function when(ms: number, locale: string, withTime: boolean): string {
	return new Intl.DateTimeFormat(locale, {
		day: "2-digit",
		month: "2-digit",
		year: withTime ? undefined : "numeric",
		hour: withTime ? "2-digit" : undefined,
		minute: withTime ? "2-digit" : undefined,
		timeZone: "Asia/Ho_Chi_Minh",
	}).format(new Date(ms));
}

/** Opens a chat at a message, as a search hit does. */
export function useOpenMessage(): (chatId: number, seq: number) => void {
	const { store } = useServices();
	return (chatId, seq) => {
		store.openWindow(chatId, seq);
		navigate(paths.chat(chatId));
	};
}

export function PointsTab() {
	const { copy, sources } = useBoard();
	const [filter, setFilter] = useState<Filter>("all");
	const [source, setSource] = useState(0);
	const [adding, setAdding] = useState(false);
	const unmatched = sources.reduce((n, s) => n + (source === 0 || s.id === source ? s.unmatchedCount : 0), 0);
	const filters: readonly [Filter, string][] = [
		["all", copy.points.all],
		["unmatched", copy.points.unmatched],
		["conflicts", copy.points.conflicts],
		["manual", copy.points.manual],
	];
	return (
		<div className="mb-page">
			<div className="mb-filters">
				{filters.map(([f, label]) => (
					<button key={f} type="button" className="mb-pill" aria-pressed={filter === f} onClick={() => setFilter(f)}>
						{label}
						{f === "unmatched" && unmatched > 0 && <span className="mb-badge bad">{unmatched}</span>}
					</button>
				))}
				<select className="mb-select" aria-label={copy.points.source} value={source} onChange={(e) => setSource(Number(e.target.value))}>
					<option value={0}>{copy.points.everySource}</option>
					{sources.map((s) => (
						<option key={s.id} value={s.id}>
							{s.name}
						</option>
					))}
				</select>
				<span className="mb-grow" />
				<button type="button" className="btn btn-sm" onClick={() => setAdding(true)} disabled={sources.length === 0}>
					{copy.points.addManual}
				</button>
			</div>
			{filter === "unmatched" ? <UnmatchedList sourceId={source} /> : <PointList key={`${filter}:${source}`} filter={filter} sourceId={source} />}
			<p className="mb-muted mb-small">{copy.points.log}</p>
			{adding && <PointDialog point={null} onClose={() => setAdding(false)} />}
		</div>
	);
}

function PointList({ filter, sourceId }: { filter: Exclude<Filter, "unmatched">; sourceId: number }) {
	const { api, board, copy, locale, sources, metrics } = useBoard();
	const open = useOpenMessage();
	const [pages, setPages] = useState<readonly Point[]>([]);
	const [before, setBefore] = useState(0);
	const [editing, setEditing] = useState<Point | null>(null);
	const [history, setHistory] = useState<Point | null>(null);
	const [original, setOriginal] = useState<Point | null>(null);
	const isFile = (id: number) => sources.find((s) => s.id === id)?.kind === "file";
	const key = `points:${board.id}:${filter}:${sourceId}:${before}`;
	const [load, reload] = useLoad(key, () =>
		api.points({ boardId: board.id, metricId: 0, sourceId, conflictsOnly: filter === "conflicts", manualOnly: filter === "manual", beforeId: before }),
	);
	if (load.kind === "error") {
		return (
			<div className="mb-state" role="alert">
				<p>{copy.loadFailed}</p>
				<button type="button" className="btn" onClick={reload}>
					{copy.retry}
				</button>
			</div>
		);
	}
	const items = load.kind === "ready" ? [...pages, ...load.data.items] : pages;
	const metricOf = (id: number) => metrics.find((m) => m.id === id);
	if (load.kind === "ready" && items.length === 0) return <p className="mb-card mb-muted">{copy.points.empty}</p>;
	return (
		<div className="mb-card">
			<div className="mb-table-wrap">
				<table className="mb-table">
					<thead>
						<tr>
							<th>{copy.points.when}</th>
							<th>{copy.points.metric}</th>
							<th className="n">{copy.points.value}</th>
							<th className="mb-wide">{copy.points.source}</th>
							<th className="mb-wide">{copy.points.state}</th>
							<th>
								<span className="sr-only">{copy.points.edit}</span>
							</th>
						</tr>
					</thead>
					<tbody>
						{items.map((p) => {
							const m = metricOf(p.metricId);
							return (
								<tr key={p.id}>
									<td>
										{(m === undefined ? null : valuePeriodLabel(copy.period, m.settings.period, todayInSaigon(new Date(p.periodStart)))) ??
											when(p.periodStart, locale, m?.settings.period === "point")}
									</td>
									<td>{m?.settings.name ?? copy.none}</td>
									<td className="n">{formatValue(p.value, m?.settings.unit ?? "", locale)}</td>
									<td className="mb-wide mb-src">{sourceName(sources, p.sourceId)}</td>
									<td className="mb-wide">
										{p.manual ? (
											<span className="mb-chip">{copy.points.typed}</span>
										) : (
											<span className="mb-chip ok">{copy.points.auto}</span>
										)}
										{p.conflict && <span className="mb-chip warn">{copy.points.conflicts}</span>}
										{p.originDeleted && <span className="mb-chip">{copy.points.originDeleted}</span>}
									</td>
									<td className="mb-actions">
										{p.chatId !== 0 && !p.originDeleted && (
											<button type="button" className="mb-link" onClick={() => open(p.chatId, p.seq)}>
												{copy.points.viewOrigin}
											</button>
										)}
										{p.rawItemId !== 0 && isFile(p.sourceId) && (
											<button type="button" className="mb-link" onClick={() => setOriginal(p)}>
												{copy.points.viewOrigin}
											</button>
										)}
										<button type="button" className="mb-link" onClick={() => setEditing(p)}>
											{copy.points.edit}
										</button>
										<button type="button" className="mb-link" onClick={() => setHistory(p)}>
											{copy.points.history}
										</button>
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			</div>
			{load.kind === "ready" && load.data.more && (
				<button
					type="button"
					className="btn btn-sm"
					onClick={() => {
						const last = load.data.items[load.data.items.length - 1];
						if (last === undefined) return;
						setPages(items);
						setBefore(last.id);
					}}
				>
					{copy.points.more}
				</button>
			)}
			{load.kind === "loading" && <p className="mb-muted">{copy.loading}</p>}
			{editing !== null && (
				<PointDialog
					point={editing}
					onClose={(changed) => {
						setEditing(null);
						if (changed) {
							setPages([]);
							setBefore(0);
							reload();
						}
					}}
				/>
			)}
			{history !== null && <EditsDialog point={history} onClose={() => setHistory(null)} />}
			{original !== null && <FileViewDialog sourceId={original.sourceId} rawItemId={original.rawItemId} versionId={0} onClose={() => setOriginal(null)} />}
		</div>
	);
}

function UnmatchedList({ sourceId }: { sourceId: number }) {
	const { api, board, copy, locale, sources, openAddSource } = useBoard();
	const open = useOpenMessage();
	const [original, setOriginal] = useState<{ readonly sourceId: number; readonly rawItemId: number } | null>(null);
	const isFile = (id: number) => sources.find((s) => s.id === id)?.kind === "file";
	const ids = sources.filter((s) => sourceId === 0 || s.id === sourceId).map((s) => s.id);
	const [load, reload] = useLoad(`unmatched:${board.id}:${ids.join(",")}`, async () => {
		const pages = await Promise.all(ids.map((id) => api.rawItems(id, "unmatched", 0).then((p) => p.items.map((item) => ({ item, sourceId: id })))));
		return pages.flat().sort((a, b) => b.item.receivedAt - a.item.receivedAt);
	});
	if (load.kind === "loading") return <p className="mb-muted">{copy.loading}</p>;
	if (load.kind === "error") {
		return (
			<div className="mb-state" role="alert">
				<p>{copy.loadFailed}</p>
				<button type="button" className="btn" onClick={reload}>
					{copy.retry}
				</button>
			</div>
		);
	}
	if (load.data.length === 0) return <p className="mb-card mb-muted">{copy.points.empty}</p>;
	return (
		<>
		<ul className="mb-card mb-list">
			{load.data.map(({ item, sourceId: src }: { item: RawItem; sourceId: number }) => (
				<li key={item.id} className="mb-list-item">
					<div className="mb-grow">
						<b>{copy.points.unmatchedTitle(when(item.receivedAt, locale, true))}</b>
						<div className="mb-muted mb-small">
							{sourceName(sources, src)}
							{item.missingAnchors.length > 0 && ` · ${copy.points.missing(item.missingAnchors.join(", "))}`}
						</div>
					</div>
					{item.chatId !== 0 && !item.originDeleted && (
						<button type="button" className="mb-link" onClick={() => open(item.chatId, item.seq)}>
							{copy.points.viewOrigin}
						</button>
					)}
					{isFile(src) && (
						<button type="button" className="mb-link" onClick={() => setOriginal({ sourceId: src, rawItemId: item.id })}>
							{copy.points.viewOrigin}
						</button>
					)}
					<button type="button" className="btn btn-sm" onClick={() => openAddSource({ boardId: board.id, sourceId: src, seq: item.seq, chatId: item.chatId })}>
						{copy.points.teachAgain}
					</button>
				</li>
			))}
		</ul>
		{original !== null && <FileViewDialog sourceId={original.sourceId} rawItemId={original.rawItemId} versionId={0} onClose={() => setOriginal(null)} />}
		</>
	);
}

/** Edits a stored value (point) or types a new one (point null). */
function PointDialog({ point, onClose }: { point: Point | null; onClose: (changed: boolean) => void }) {
	const { api, copy, metrics, sources, reloadMetrics, toast, errorText } = useBoard();
	const id = useId();
	const today = formatDay(todayInSaigon(new Date()));
	const [metricId, setMetricId] = useState(point?.metricId ?? metrics[0]?.id ?? 0);
	const [sourceId, setSourceId] = useState(point?.sourceId ?? sources[0]?.id ?? 0);
	const [date, setDate] = useState(point === null ? today : formatDay(todayInSaigon(new Date(point.periodStart))));
	const [value, setValue] = useState(point?.value ?? "");
	const [busy, setBusy] = useState(false);
	const decimal = typedDecimal(value);
	const valid = decimal !== null && metricId !== 0 && sourceId !== 0 && parseDay(date) !== null;
	const submit = () => {
		if (!valid || busy) return;
		setBusy(true);
		api.setPoint(metricId, sourceId, date, decimal).then(
			() => {
				toast(copy.saved);
				reloadMetrics();
				onClose(true);
			},
			(err: unknown) => {
				setBusy(false);
				toast(errorText(err));
			},
		);
	};
	return (
		<Modal labelledBy={id} onClose={() => onClose(false)}>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					submit();
				}}
			>
				<DialogHead id={id} title={point === null ? copy.points.addTitle : copy.points.editTitle} onClose={() => onClose(false)} />
				<div className="dlg-body mb-form-grid">
					<label className="mb-field">
						<span>{copy.points.metric}</span>
						<select value={metricId} disabled={point !== null} onChange={(e) => setMetricId(Number(e.target.value))}>
							{metrics.map((m) => (
								<option key={m.id} value={m.id}>
									{m.settings.name}
								</option>
							))}
						</select>
					</label>
					<label className="mb-field">
						<span>{copy.points.source}</span>
						<select value={sourceId} disabled={point !== null} onChange={(e) => setSourceId(Number(e.target.value))}>
							{sources.map((s) => (
								<option key={s.id} value={s.id}>
									{s.name}
								</option>
							))}
						</select>
					</label>
					<label className="mb-field">
						<span>{copy.points.date}</span>
						<input type="date" value={date} disabled={point !== null} onChange={(e) => setDate(e.target.value)} />
					</label>
					<label className="mb-field">
						<span>{copy.points.newValue}</span>
						<input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} aria-invalid={value !== "" && decimal === null} />
						<small className="mb-muted">{value !== "" && decimal === null ? copy.points.badValue : copy.points.valueHint}</small>
					</label>
				</div>
				<div className="dlg-foot">
					<button type="button" className="btn" onClick={() => onClose(false)}>
						{copy.cancel}
					</button>
					<button type="submit" className="btn btn-primary" disabled={!valid} aria-busy={busy}>
						{copy.save}
					</button>
				</div>
			</form>
		</Modal>
	);
}

function EditsDialog({ point, onClose }: { point: Point; onClose: () => void }) {
	const { api, copy, locale, sources, metrics } = useBoard();
	const id = useId();
	const [load] = useLoad(`edits:${point.id}`, () => api.pointEdits(point.id));
	const unit = metrics.find((m) => m.id === point.metricId)?.settings.unit ?? "";
	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={copy.points.editsTitle} onClose={onClose} />
			<div className="dlg-body stack">
				{load.kind === "loading" && <p className="mb-muted">{copy.loading}</p>}
				{load.kind === "error" && <p role="alert">{copy.loadFailed}</p>}
				{load.kind === "ready" &&
					(load.data.length === 0 ? (
						<p className="mb-muted">{copy.points.noEdits}</p>
					) : (
						<ul className="mb-list">
							{load.data.map((e) => (
								<li key={`${e.at}:${e.newValue}`} className="mb-list-item">
									<div className="mb-grow">
										<b>
											{formatValue(e.oldValue, unit, locale)} → {formatValue(e.newValue, unit, locale)}
										</b>
										<div className="mb-muted mb-small">
											{when(e.at, locale, true)} · {e.bySource !== 0 ? `${copy.points.bySource} (${sourceName(sources, e.bySource)})` : copy.points.byYou}
										</div>
									</div>
								</li>
							))}
						</ul>
					))}
			</div>
		</Modal>
	);
}
