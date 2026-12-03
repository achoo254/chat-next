// «Thêm nguồn» for file, webhook and manual sources: step 2 creates the
// source (name, board, reading new versions at once, the silence reminder),
// step 3 teaches a file source which cells and columns to read on a grid
// of the newest version (the preview is the server's own reading) or tells
// a webhook source which JSON keys it takes, or which numbers of a sample
// text. Step 4 is the chat flow's binding step. Step 3 has no way back:
// the source exists by then, and step 2 would make another.
import { useMemo, useState, type ReactNode } from "react";
import { learnMetricTemplate, MetricMarkError, readMetricTemplate, type MetricMark, type MetricTemplate } from "@achoo254/chat-core";
import { useI18n } from "../i18n/i18n.tsx";
import { useServices } from "../messaging/data/services.tsx";
import type { Board, FileView, KeyField, MetricsApi, SheetCell, SheetColumn, SheetTemplate, Source, Template } from "./metrics-api.ts";
import { metricsClient } from "./metrics-client.ts";
import { errorText, useLoad } from "./metrics-data.ts";
import { cellName, formatValue, nextFieldKey, opId, todayInSaigon } from "./metrics-model.ts";
import { lineLabel, SampleText } from "./metrics-sample-text.tsx";
import { useMetricsCopy } from "./use-metrics-copy.ts";

export type FeedKind = "file" | "webhook" | "manual";

export const UNITS = ["", "%", "k", "tr", "tỷ"] as const;
const SILENCE_DAYS = [0, 1, 2, 3, 7, 14, 30] as const;

function Foot({ children }: { children: ReactNode }) {
	return <div className="dlg-foot">{children}</div>;
}

/** Step 2: the source itself. */
export function FeedStep({
	kind,
	boards,
	boardId,
	onBoard,
	onBack,
	onCreated,
}: {
	kind: FeedKind;
	boards: readonly Board[];
	boardId: number;
	onBoard: (id: number) => void;
	onBack: () => void;
	onCreated: (source: Source, webhookUrl: string) => void;
}) {
	const copy = useMetricsCopy();
	const { transport, toasts } = useServices();
	const [name, setName] = useState("");
	const [readOnNew, setReadOnNew] = useState(true);
	const [silenceDays, setSilenceDays] = useState(0);
	const [busy, setBusy] = useState(false);
	const [op] = useState(opId);
	const fallback = copy.sources.kinds[kind];
	const create = () => {
		if (boardId === 0 || busy) return;
		setBusy(true);
		metricsClient(transport)
			.createFeedSource({ boardId, name: (name.trim() || fallback).slice(0, 80), kind, readOnNew, silenceDays }, op)
			.then(
				(r) => onCreated(r.source, r.webhookUrl),
				(err: unknown) => {
					setBusy(false);
					toasts.show(errorText(copy, err));
				},
			);
	};
	return (
		<>
			<div className="mb-add-body one">
				<div className="mb-add-col">
					<div className="mb-form-grid">
						<label className="mb-field">
							<span>{copy.add.board}</span>
							<select value={boardId} onChange={(e) => onBoard(Number(e.target.value))}>
								{boards.map((b) => (
									<option key={b.id} value={b.id}>
										{b.name}
									</option>
								))}
							</select>
						</label>
						<label className="mb-field">
							<span>{copy.add.sourceName}</span>
							<input value={name} maxLength={80} placeholder={fallback} onChange={(e) => setName(e.target.value)} />
						</label>
						<label className="mb-field">
							<span>{copy.feeds.silence}</span>
							<select value={silenceDays} onChange={(e) => setSilenceDays(Number(e.target.value))}>
								{SILENCE_DAYS.map((d) => (
									<option key={d} value={d}>
										{d === 0 ? copy.feeds.silenceAuto : copy.feeds.silenceDays(d)}
									</option>
								))}
							</select>
						</label>
					</div>
					{kind === "file" && (
						<div className="mb-field">
							<label className="mb-check">
								<input type="checkbox" checked={readOnNew} onChange={(e) => setReadOnNew(e.target.checked)} />
								{copy.feeds.readOnNew}
							</label>
							<span className="mb-small">{copy.feeds.readOnNewHint}</span>
						</div>
					)}
					{kind === "file" && <p className="mb-muted mb-small">{copy.feeds.uploadHint}</p>}
					{kind === "webhook" && <p className="mb-muted mb-small">{copy.feeds.urlHint}</p>}
					{kind === "manual" && <p className="mb-muted mb-small">{copy.feeds.noteHint}</p>}
				</div>
			</div>
			<Foot>
				<button type="button" className="btn" onClick={onBack}>
					{copy.back}
				</button>
				<button type="button" className="btn btn-primary" disabled={boardId === 0} onClick={create} aria-busy={busy}>
					{copy.add.createSource}
				</button>
			</Foot>
		</>
	);
}

/** A file input that uploads the file picked as a new version of a file source. */
export function UploadVersion({ api, sourceId, onDone, primary }: { api: MetricsApi; sourceId: number; onDone: () => void; primary: boolean }) {
	const copy = useMetricsCopy();
	const { toasts } = useServices();
	const [busy, setBusy] = useState(false);
	const pick = (file: File | undefined) => {
		if (file === undefined || busy) return;
		setBusy(true);
		api.uploadFile(file)
			.then((fileId) => api.addFileVersion(sourceId, fileId))
			.then(
				() => {
					setBusy(false);
					toasts.show(copy.feeds.uploaded);
					onDone();
				},
				(err: unknown) => {
					setBusy(false);
					toasts.show(errorText(copy, err));
				},
			);
	};
	return (
		<label className={`btn btn-sm ${primary ? "btn-primary" : ""}`} aria-busy={busy}>
			{busy ? copy.feeds.uploading : copy.feeds.upload}
			<input
				type="file"
				className="sr-only"
				accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
				disabled={busy}
				onChange={(e) => {
					pick(e.target.files?.[0]);
					e.target.value = "";
				}}
			/>
		</label>
	);
}

/** A sheet of a version as a grid; cells read (or picked) are shaded. */
export function SheetGrid({
	view,
	marked,
	headerRow,
	onCell,
}: {
	view: FileView;
	marked: ReadonlySet<string>;
	/** 1-based; 0: none. */
	headerRow: number;
	onCell?: (col: number, row: number, text: string) => void;
}) {
	const width = view.rows.reduce((n, r) => Math.max(n, r.length), 0);
	const cols = Array.from({ length: width }, (_, c) => cellName(c, 0).replace(/\d+$/, ""));
	return (
		<div className="mb-grid-wrap">
			<table className="mb-grid">
				<thead>
					<tr>
						<th />
						{cols.map((c) => (
							<th key={c} scope="col">
								{c}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{view.rows.map((row, r) => (
						<tr key={r} className={r + 1 === headerRow ? "head" : undefined}>
							<th scope="row">{r + 1}</th>
							{cols.map((_, c) => {
								const text = row[c] ?? "";
								const name = cellName(c, r);
								const on = marked.has(name);
								return (
									<td key={name} className={on ? "hl" : undefined}>
										{onCell === undefined || text === "" ? (
											text
										) : (
											<button type="button" aria-pressed={on} title={name} onClick={() => onCell(c, r, text)}>
												{text}
											</button>
										)}
									</td>
								);
							})}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

interface PickedCell extends SheetCell {
	/** The words next to the cell, for the metric made from it. */
	readonly label: string;
}

/** Step 3 of a file source: the cells and columns to read. */
export function SheetTeachStep({
	source,
	onSaved,
}: {
	source: Source;
	onSaved: (t: Template, labels: Readonly<Record<string, string>>) => void;
}) {
	const copy = useMetricsCopy();
	const { locale } = useI18n();
	const { transport, toasts } = useServices();
	const api = metricsClient(transport);
	const [uploads, setUploads] = useState(0);
	const [pickedSheet, setSheet] = useState("");
	const [view] = useLoad(`sheet:${source.id}:${uploads}:${pickedSheet}`, async () => {
		const versions = await api.fileVersions(source.id);
		return versions.length === 0 ? null : api.fileView(source.id, 0, versions[0]?.id ?? 0, pickedSheet);
	});
	const sheet = view.kind === "ready" && view.data !== null ? view.data.sheet : "";
	const [headerRow, setHeaderRow] = useState(1);
	const [dateHeader, setDateHeader] = useState("");
	const [columns, setColumns] = useState<readonly SheetColumn[]>([]);
	const [cells, setCells] = useState<readonly PickedCell[]>([]);
	const [busy, setBusy] = useState(false);
	const [op] = useState(opId);
	const keys = [...columns.map((c) => c.key), ...cells.map((c) => c.key)];
	const template: SheetTemplate = {
		cells: cells.map(({ key, sheet: s, cell, unit }) => ({ key, sheet: s, cell, unit })),
		tables: columns.length === 0 ? [] : [{ sheet, headerRow, dateHeader, columns }],
	};
	const empty = keys.length === 0;
	const [preview] = useLoad(`sheet-preview:${source.id}:${uploads}:${JSON.stringify(template)}`, () =>
		empty ? Promise.resolve(null) : api.previewSheet(source.id, 0, template),
	);
	const marked = new Set<string>(preview.kind === "ready" && preview.data !== null ? preview.data.values.map((v) => v.cell.split("!")[1] ?? "") : []);
	const header = view.kind === "ready" && view.data !== null ? (view.data.rows[headerRow - 1] ?? []) : [];
	const pickCell = (col: number, row: number, text: string) => {
		if (view.kind !== "ready" || view.data === null) return;
		if (row + 1 === headerRow) {
			if (text === dateHeader) return;
			const had = columns.find((c) => c.header === text);
			setColumns(had !== undefined ? columns.filter((c) => c !== had) : [...columns, { key: nextFieldKey(keys), header: text, unit: "" }]);
			return;
		}
		const name = cellName(col, row);
		const had = cells.find((c) => c.cell === name && c.sheet === sheet);
		const rowText = view.data.rows[row] ?? [];
		const label = (col > 0 ? rowText[col - 1] : undefined) || (row > 0 ? view.data.rows[row - 1]?.[col] : undefined) || name;
		setCells(had !== undefined ? cells.filter((c) => c !== had) : [...cells, { key: nextFieldKey(keys), sheet, cell: name, unit: "", label }]);
	};
	const save = () => {
		if (empty || busy) return;
		setBusy(true);
		const labels = Object.fromEntries([...columns.map((c) => [c.key, c.header]), ...cells.map((c) => [c.key, c.label])]);
		api.createSheetTemplate(source.id, template, op).then(
			(t) => onSaved(t, labels),
			(err: unknown) => {
				setBusy(false);
				toasts.show(errorText(copy, err));
			},
		);
	};
	const unitSelect = (unit: string, label: string, onUnit: (u: string) => void) => (
		<select className="mb-select" aria-label={`${copy.feeds.unit} · ${label}`} value={unit} onChange={(e) => onUnit(e.target.value)}>
			{UNITS.map((u) => (
				<option key={u} value={u}>
					{u === "" ? copy.feeds.unitNone : u}
				</option>
			))}
		</select>
	);
	return (
		<>
			<div className="mb-add-body">
				<div className="mb-add-col">
					<div className="mb-acts">
						<UploadVersion api={api} sourceId={source.id} onDone={() => setUploads((n) => n + 1)} primary={view.kind === "ready" && view.data === null} />
						{view.kind === "ready" && view.data !== null && view.data.sheets.length > 1 && (
							<select className="mb-select" aria-label={copy.feeds.sheet} value={sheet} onChange={(e) => setSheet(e.target.value)}>
								{view.data.sheets.map((s) => (
									<option key={s} value={s}>
										{s}
									</option>
								))}
							</select>
						)}
						{view.kind === "ready" && view.data !== null && (
							<label className="mb-check">
								{copy.feeds.headerRow}
								<input
									type="number"
									className="mb-select"
									min={1}
									max={Math.max(1, view.data.rows.length)}
									value={headerRow}
									onChange={(e) => {
										setHeaderRow(Math.max(1, Number(e.target.value) || 1));
										setColumns([]);
										setDateHeader("");
									}}
								/>
							</label>
						)}
					</div>
					{view.kind === "loading" && <p className="mb-muted">{copy.loading}</p>}
					{view.kind === "error" && <p className="mb-small bad">{errorText(copy, view.error)}</p>}
					{view.kind === "ready" && view.data === null && <p className="mb-muted">{copy.feeds.noVersion}</p>}
					{view.kind === "ready" && view.data !== null && (
						<>
							<p className="mb-muted mb-small">{copy.feeds.pickHint}</p>
							<SheetGrid view={view.data} marked={marked} headerRow={headerRow} onCell={pickCell} />
						</>
					)}
				</div>
				<div className="mb-add-col side">
					<h3>{copy.feeds.fields}</h3>
					{columns.length > 0 && (
						<label className="mb-field">
							<span>{copy.feeds.dateColumn}</span>
							<select value={dateHeader} onChange={(e) => setDateHeader(e.target.value)}>
								<option value="">{copy.feeds.noDate}</option>
								{header
									.filter((h) => h !== "" && !columns.some((c) => c.header === h))
									.map((h) => (
										<option key={h} value={h}>
											{h}
										</option>
									))}
							</select>
						</label>
					)}
					{empty && <p className="mb-muted mb-small">{copy.feeds.noFields}</p>}
					{!empty && (
						<table className="mb-table">
							<tbody>
								{columns.map((c) => (
									<tr key={c.key}>
										<td>{copy.feeds.column(c.header)}</td>
										<td>{unitSelect(c.unit, c.header, (unit) => setColumns(columns.map((x) => (x === c ? { ...x, unit } : x))))}</td>
										<td>
											<button type="button" className="mb-link" onClick={() => setColumns(columns.filter((x) => x !== c))}>
												{copy.feeds.removeField}
											</button>
										</td>
									</tr>
								))}
								{cells.map((c) => (
									<tr key={c.key}>
										<td>{copy.feeds.cell(c.cell)}</td>
										<td>{unitSelect(c.unit, c.cell, (unit) => setCells(cells.map((x) => (x === c ? { ...x, unit } : x))))}</td>
										<td>
											<button type="button" className="mb-link" onClick={() => setCells(cells.filter((x) => x !== c))}>
												{copy.feeds.removeField}
											</button>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					)}
					{preview.kind === "ready" && preview.data !== null && (
						<>
							<p className="mb-small">{copy.feeds.previewRead(preview.data.values.length)}</p>
							{preview.data.missing.length > 0 && <p className="mb-small bad">{copy.feeds.missing(preview.data.missing.join(", "))}</p>}
							<table className="mb-table">
								<tbody>
									{preview.data.values.slice(0, 8).map((v) => (
										<tr key={`${v.key}:${v.cell}`}>
											<td>{v.cell}</td>
											<td>{v.periodStart}</td>
											<td className="n">{formatValue(v.value, v.unit, locale)}</td>
										</tr>
									))}
								</tbody>
							</table>
						</>
					)}
				</div>
			</div>
			<Foot>
				<button type="button" className="btn btn-primary" disabled={empty} onClick={save} aria-busy={busy}>
					{copy.add.saveTemplate}
				</button>
			</Foot>
		</>
	);
}

/** The private URL of a webhook source, with a copy button. */
export function WebhookUrl({ url }: { url: string }) {
	const copy = useMetricsCopy();
	const { toasts } = useServices();
	return (
		<div className="mb-field">
			<span>{copy.feeds.url}</span>
			<div className="mb-url">
				<input readOnly value={url} aria-label={copy.feeds.url} onFocus={(e) => e.target.select()} />
				<button
					type="button"
					className="btn btn-sm"
					onClick={() => {
						navigator.clipboard.writeText(url).then(
							() => toasts.show(copy.feeds.copied),
							() => undefined,
						);
					}}
				>
					{copy.feeds.copyUrl}
				</button>
			</div>
			<span className="mb-small">{copy.feeds.urlHint}</span>
		</div>
	);
}

const KEY_PATTERN = /^[a-z0-9_]{1,40}$/;

/** Step 3 of a webhook source: the JSON keys it takes, or the numbers of a sample text. */
export function HookTeachStep({
	source,
	url,
	onSaved,
}: {
	source: Source;
	/** "" when the dialog did not create the source: loaded. */
	url: string;
	onSaved: (t: Template, labels: Readonly<Record<string, string>>) => void;
}) {
	const copy = useMetricsCopy();
	const { locale } = useI18n();
	const { transport, toasts } = useServices();
	const api = metricsClient(transport);
	const [hook] = useLoad(`hook:${source.id}:${url}`, () => (url !== "" ? Promise.resolve({ url, rotatedAt: 0 }) : api.webhook(source.id)));
	const [format, setFormat] = useState<"json" | "text">("json");
	const [keys, setKeys] = useState<readonly KeyField[]>([{ key: "", unit: "" }]);
	const [sample, setSample] = useState("");
	const [marks, setMarks] = useState<readonly MetricMark[]>([]);
	const [problem, setProblem] = useState("");
	const [busy, setBusy] = useState(false);
	const [op] = useState(opId);
	const learned = useMemo((): MetricTemplate | null => {
		if (sample.trim() === "" || marks.length === 0) return null;
		try {
			return learnMetricTemplate(sample, marks);
		} catch {
			return null;
		}
	}, [sample, marks]);
	const values = learned === null ? null : readMetricTemplate(learned, sample, todayInSaigon(new Date()));
	const cleanKeys = keys.filter((k) => k.key.trim() !== "").map((k) => ({ key: k.key.trim(), unit: k.unit }));
	const keysValid =
		cleanKeys.length > 0 && cleanKeys.every((k) => KEY_PATTERN.test(k.key) && k.key !== "period") && new Set(cleanKeys.map((k) => k.key)).size === cleanKeys.length;
	const toggle = (start: number, end: number) => {
		const has = marks.find((m) => m.start === start);
		const next = has !== undefined ? marks.filter((m) => m !== has) : [...marks, { key: nextFieldKey(marks.map((m) => m.key)), start, end }];
		try {
			if (next.length > 0) learnMetricTemplate(sample, next);
			setProblem("");
			setMarks(next);
		} catch (err) {
			setProblem(err instanceof MetricMarkError ? (copy.add.markErrors[err.problem] ?? "") : "");
		}
	};
	const save = () => {
		if (busy) return;
		const saving =
			format === "json"
				? keysValid
					? api.createKeysTemplate(source.id, cleanKeys, op).then((t) => ({ t, labels: Object.fromEntries(cleanKeys.map((k) => [k.key, k.key])) }))
					: null
				: learned !== null
					? api.createTextTemplate(source.id, sample, marks, op).then((t) => ({ t, labels: Object.fromEntries(marks.map((m) => [m.key, lineLabel(sample, m.start)])) }))
					: null;
		if (saving === null) return;
		setBusy(true);
		saving.then(
			({ t, labels }) => onSaved(t, labels),
			(err: unknown) => {
				setBusy(false);
				toasts.show(errorText(copy, err));
			},
		);
	};
	return (
		<>
			<div className="mb-add-body">
				<div className="mb-add-col">
					{hook.kind === "ready" && <WebhookUrl url={hook.data.url} />}
					{hook.kind === "error" && <p className="mb-small bad">{errorText(copy, hook.error)}</p>}
					<div className="mb-field">
						<span>{copy.feeds.format}</span>
						<div className="mb-seg" role="group" aria-label={copy.feeds.format}>
							{(["json", "text"] as const).map((f) => (
								<button key={f} type="button" aria-pressed={format === f} onClick={() => setFormat(f)}>
									{copy.feeds.formats[f]}
								</button>
							))}
						</div>
					</div>
					{format === "json" ? (
						<fieldset className="mb-field">
							<legend>{copy.feeds.keys}</legend>
							<span className="mb-small">{copy.feeds.keyHint}</span>
							{keys.map((k, i) => (
								<div key={i} className="mb-url">
									<input
										value={k.key}
										maxLength={40}
										placeholder={copy.feeds.keyPlaceholder}
										aria-label={copy.feeds.keys}
										aria-invalid={k.key !== "" && (!KEY_PATTERN.test(k.key) || k.key === "period")}
										onChange={(e) => setKeys(keys.map((x, j) => (j === i ? { ...x, key: e.target.value.toLowerCase() } : x)))}
									/>
									<select
										className="mb-select"
										aria-label={copy.feeds.unit}
										value={k.unit}
										onChange={(e) => setKeys(keys.map((x, j) => (j === i ? { ...x, unit: e.target.value } : x)))}
									>
										{UNITS.map((u) => (
											<option key={u} value={u}>
												{u === "" ? copy.feeds.unitNone : u}
											</option>
										))}
									</select>
									<button type="button" className="mb-link" onClick={() => setKeys(keys.length === 1 ? [{ key: "", unit: "" }] : keys.filter((_, j) => j !== i))}>
										{copy.feeds.removeField}
									</button>
								</div>
							))}
							<button type="button" className="btn btn-sm" disabled={keys.length >= 50} onClick={() => setKeys([...keys, { key: "", unit: "" }])}>
								{copy.feeds.addKey}
							</button>
						</fieldset>
					) : (
						<>
							<label className="mb-field">
								<span>{copy.feeds.sample}</span>
								<textarea
									className="mb-textarea"
									rows={5}
									value={sample}
									placeholder={copy.feeds.samplePlaceholder}
									onChange={(e) => {
										setSample(e.target.value);
										setMarks([]);
										setProblem("");
									}}
								/>
							</label>
							{sample.trim() !== "" && <SampleText text={sample} marks={marks} onToggle={toggle} />}
							{problem !== "" && (
								<p className="mb-small bad" role="alert">
									{problem}
								</p>
							)}
						</>
					)}
				</div>
				<div className="mb-add-col side">
					<h3>{copy.add.preview}</h3>
					{format === "json" && <pre className="mb-code">{JSON.stringify(Object.fromEntries([...cleanKeys.map((k) => [k.key, 0]), ["period", "YYYY-MM-DD"]]), null, 2)}</pre>}
					{format === "text" && values !== null && learned !== null && (
						<table className="mb-table">
							<tbody>
								{learned.fields.map((f) => {
									const v = values.values.find((x) => x.key === f.key);
									return (
										<tr key={f.key}>
											<td>{f.block === "" ? f.anchor : `${f.block} · ${f.anchor}`}</td>
											<td className="n">{v === undefined ? copy.none : formatValue(v.value, v.unit, locale)}</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					)}
				</div>
			</div>
			<Foot>
				<button type="button" className="btn btn-primary" disabled={format === "json" ? !keysValid : learned === null} onClick={save} aria-busy={busy}>
					{copy.add.saveTemplate}
				</button>
			</Foot>
		</>
	);
}
