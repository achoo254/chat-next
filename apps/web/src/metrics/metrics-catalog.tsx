// Chỉ số: the board's metrics, where each is read from, what is shown when
// sources differ, its target and whether it is pinned on Tổng quan; a
// metric is created or edited in a dialog, and bound to a figure of a
// source's template in another.
import { useId, useState } from "react";
import { DialogHead, Modal, Switch } from "../messaging/ui/parts.tsx";
import type { BoardMetric, MetricPeriod, MetricSettings, Template } from "./metrics-api.ts";
import { sourceName, useBoard, useLoad } from "./metrics-data.ts";
import { formatValue, opId, typedDecimal } from "./metrics-model.ts";

const PERIODS: readonly MetricPeriod[] = ["day", "week", "month", "quarter", "point"];

export function CatalogTab() {
	const { api, copy, locale, metrics, sources, reloadMetrics, toast, errorText } = useBoard();
	const [editing, setEditing] = useState<BoardMetric | "new" | null>(null);
	const [binding, setBinding] = useState<BoardMetric | null>(null);
	const save = (m: BoardMetric, settings: MetricSettings) => {
		api.updateMetric(m.id, settings).then(reloadMetrics, (err: unknown) => toast(errorText(err)));
	};
	return (
		<div className="mb-page">
			<div className="mb-filters">
				<span className="mb-muted mb-small">{copy.metrics.lede}</span>
				<span className="mb-grow" />
				<button type="button" className="btn btn-sm" onClick={() => setEditing("new")}>
					+ {copy.metrics.add}
				</button>
			</div>
			{metrics.length === 0 ? (
				<p className="mb-card mb-muted">{copy.metrics.empty}</p>
			) : (
				<div className="mb-card mb-table-wrap">
					<table className="mb-table">
						<thead>
							<tr>
								<th>{copy.metrics.name}</th>
								<th>{copy.metrics.unit}</th>
								<th>{copy.metrics.from}</th>
								<th>{copy.metrics.whenDiffer}</th>
								<th className="mb-wide">{copy.metrics.target}</th>
								<th>{copy.metrics.pin}</th>
							</tr>
						</thead>
						<tbody>
							{metrics.map((m) => {
								const s = m.settings;
								return (
									<tr key={m.id}>
										<td>
											<button type="button" className="mb-link" onClick={() => setEditing(m)}>
												{s.name}
											</button>
										</td>
										<td>{s.unit || copy.none}</td>
										<td>
											{m.bindings.length === 0 ? (
												<span className="mb-muted">{copy.metrics.noSource}</span>
											) : (
												m.bindings.map((b) => (
													<div key={b.sourceId} className="mb-src">
														{sourceName(sources, b.sourceId)}
													</div>
												))
											)}
											<button type="button" className="mb-link" onClick={() => setBinding(m)}>
												{copy.metrics.bind}
											</button>
										</td>
										<td>
											{m.bindings.length < 2 ? (
												<span className="mb-muted">{m.bindings.length === 0 ? copy.none : copy.metrics.oneSource}</span>
											) : (
												<select
													className="mb-select"
													aria-label={copy.metrics.whenDiffer}
													value={s.conflictRule === "prefer_source" ? String(s.preferredSourceId) : "latest"}
													onChange={(e) =>
														save(
															m,
															e.target.value === "latest"
																? { ...s, conflictRule: "latest", preferredSourceId: 0 }
																: { ...s, conflictRule: "prefer_source", preferredSourceId: Number(e.target.value) },
														)
													}
												>
													<option value="latest">{copy.metrics.latest}</option>
													{m.bindings.map((b) => (
														<option key={b.sourceId} value={b.sourceId}>
															{copy.metrics.prefer(sourceName(sources, b.sourceId))}
														</option>
													))}
												</select>
											)}
										</td>
										<td className="mb-wide">{s.target === "" ? copy.none : formatValue(s.target, s.unit, locale)}</td>
										<td>
											<Switch checked={s.pinned} label={copy.metrics.pinLabel(s.name)} onChange={(pinned) => save(m, { ...s, pinned })} />
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}
			{editing !== null && <MetricDialog metric={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
			{binding !== null && <BindDialog metric={binding} onClose={() => setBinding(null)} />}
		</div>
	);
}

const EMPTY: MetricSettings = {
	name: "",
	unit: "",
	period: "month",
	aggregate: "sum",
	conflictRule: "latest",
	preferredSourceId: 0,
	target: "",
	conflictThreshold: "0.5",
	swingThreshold: "30",
	pinned: false,
	sort: 0,
};

function MetricDialog({ metric, onClose }: { metric: BoardMetric | null; onClose: () => void }) {
	const { api, board, copy, reloadMetrics, toast, errorText } = useBoard();
	const id = useId();
	const [s, setS] = useState<MetricSettings>(metric?.settings ?? EMPTY);
	const [busy, setBusy] = useState(false);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [op] = useState(opId);
	const target = s.target === "" ? "" : typedDecimal(s.target);
	const conflict = typedDecimal(s.conflictThreshold);
	const swing = typedDecimal(s.swingThreshold);
	const valid = s.name.trim() !== "" && target !== null && conflict !== null && swing !== null;
	const done = () => {
		reloadMetrics();
		onClose();
	};
	const fail = (err: unknown) => {
		setBusy(false);
		toast(errorText(err));
	};
	const submit = () => {
		if (!valid || target === null || conflict === null || swing === null || busy) return;
		setBusy(true);
		const settings = { ...s, name: s.name.trim(), target, conflictThreshold: conflict, swingThreshold: swing };
		(metric === null ? api.createMetric(board.id, settings, op) : api.updateMetric(metric.id, settings)).then(done, fail);
	};
	const remove = () => {
		if (metric === null) return;
		setBusy(true);
		api.deleteMetric(metric.id).then(done, fail);
	};
	return (
		<Modal labelledBy={id} onClose={onClose} className="large">
			<form
				onSubmit={(e) => {
					e.preventDefault();
					submit();
				}}
			>
				<DialogHead id={id} title={metric === null ? copy.metrics.createTitle : copy.metrics.editTitle} onClose={onClose} />
				<div className="dlg-body mb-form-grid">
					<label className="mb-field">
						<span>{copy.metrics.name}</span>
						<input value={s.name} maxLength={80} onChange={(e) => setS({ ...s, name: e.target.value })} />
					</label>
					<label className="mb-field">
						<span>{copy.metrics.unit}</span>
						<input value={s.unit} maxLength={20} onChange={(e) => setS({ ...s, unit: e.target.value })} />
						<small className="mb-muted">{copy.metrics.unitHint}</small>
					</label>
					<label className="mb-field">
						<span>{copy.metrics.period}</span>
						<select value={s.period} onChange={(e) => setS({ ...s, period: PERIODS.find((p) => p === e.target.value) ?? s.period })}>
							{PERIODS.map((p) => (
								<option key={p} value={p}>
									{copy.metrics.periods[p]}
								</option>
							))}
						</select>
					</label>
					<label className="mb-field">
						<span>{copy.metrics.aggregate}</span>
						<select value={s.aggregate} onChange={(e) => setS({ ...s, aggregate: e.target.value === "last" ? "last" : "sum" })}>
							<option value="sum">{copy.metrics.aggregates.sum}</option>
							<option value="last">{copy.metrics.aggregates.last}</option>
						</select>
					</label>
					<label className="mb-field">
						<span>{copy.metrics.target}</span>
						<input inputMode="decimal" value={s.target} onChange={(e) => setS({ ...s, target: e.target.value })} aria-invalid={target === null} />
					</label>
					<label className="mb-field">
						<span>{copy.metrics.conflictThreshold}</span>
						<input inputMode="decimal" value={s.conflictThreshold} onChange={(e) => setS({ ...s, conflictThreshold: e.target.value })} aria-invalid={conflict === null} />
					</label>
					<label className="mb-field">
						<span>{copy.metrics.swingThreshold}</span>
						<input inputMode="decimal" value={s.swingThreshold} onChange={(e) => setS({ ...s, swingThreshold: e.target.value })} aria-invalid={swing === null} />
					</label>
					<div className="mb-field mb-switch-row">
						<span>{copy.metrics.pin}</span>
						<Switch checked={s.pinned} label={copy.metrics.pin} onChange={(pinned) => setS({ ...s, pinned })} />
					</div>
					{metric !== null && <p className="mb-muted mb-small mb-span">{copy.metrics.lockedUnit}</p>}
				</div>
				<div className="dlg-foot">
					{metric !== null &&
						(confirmDelete ? (
							<button type="button" className="btn btn-danger" onClick={remove} aria-busy={busy}>
								{copy.metrics.deleteConfirm}
							</button>
						) : (
							<button type="button" className="btn-danger-text" onClick={() => setConfirmDelete(true)}>
								{copy.metrics.delete}
							</button>
						))}
					<span className="mb-grow" />
					<button type="button" className="btn" onClick={onClose}>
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

function BindDialog({ metric, onClose }: { metric: BoardMetric; onClose: () => void }) {
	const { api, copy, sources, reloadMetrics, reloadSources, toast, errorText } = useBoard();
	const id = useId();
	const chatSources = sources.filter((s) => s.kind === "chat");
	const [sourceId, setSourceId] = useState(metric.bindings[0]?.sourceId ?? chatSources[0]?.id ?? 0);
	const current = metric.bindings.find((b) => b.sourceId === sourceId);
	const [choice, setChoice] = useState(current === undefined ? "" : `${current.templateId}:${current.fieldKey}`);
	const [busy, setBusy] = useState(false);
	const [templates] = useLoad(`templates:${sourceId}`, () => (sourceId === 0 ? Promise.resolve<readonly Template[]>([]) : api.templates(sourceId)));
	const done = () => {
		reloadMetrics();
		reloadSources();
		onClose();
	};
	const fail = (err: unknown) => {
		setBusy(false);
		toast(errorText(err));
	};
	const submit = () => {
		const [tpl, key] = choice.split(":");
		if (tpl === undefined || key === undefined || busy) return;
		setBusy(true);
		api.bind(metric.id, { sourceId, templateId: Number(tpl), fieldKey: key }).then(done, fail);
	};
	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={copy.metrics.bindTitle(metric.settings.name)} onClose={onClose} />
			<div className="dlg-body stack">
				<label className="mb-field">
					<span>{copy.points.source}</span>
					<select
						value={sourceId}
						onChange={(e) => {
							setSourceId(Number(e.target.value));
							setChoice("");
						}}
					>
						{chatSources.map((s) => (
							<option key={s.id} value={s.id}>
								{s.name}
							</option>
						))}
					</select>
				</label>
				<label className="mb-field">
					<span>{copy.metrics.field}</span>
					<select value={choice} onChange={(e) => setChoice(e.target.value)}>
						<option value="">{copy.metrics.pickField}</option>
						{templates.kind === "ready" &&
							templates.data.flatMap((t) =>
								t.fields.map((f) => (
									<option key={`${t.id}:${f.key}`} value={`${t.id}:${f.key}`}>
										{f.block === "" ? f.anchor : `${f.block} · ${f.anchor}`}
										{f.index > 0 ? ` (${f.index + 1})` : ""}
									</option>
								)),
							)}
					</select>
				</label>
				<p className="mb-muted mb-small">{copy.metrics.rebindNote}</p>
			</div>
			<div className="dlg-foot">
				{current !== undefined && (
					<button type="button" className="btn-danger-text" onClick={() => api.unbind(metric.id, sourceId).then(done, fail)}>
						{copy.metrics.unbind}
					</button>
				)}
				<span className="mb-grow" />
				<button type="button" className="btn" onClick={onClose}>
					{copy.cancel}
				</button>
				<button type="button" className="btn btn-primary" disabled={choice === ""} onClick={submit} aria-busy={busy}>
					{copy.save}
				</button>
			</div>
		</Modal>
	);
}
