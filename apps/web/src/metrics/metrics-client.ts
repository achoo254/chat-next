// Connect implementation of MetricsApi (metrics-api.ts). Loaded with the
// metric boards screens, and once the app is idle by the gate that decides
// whether «Kinh doanh» shows; never with the first chat screen.
import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import {
	MetricAggregate,
	MetricAlertKind,
	MetricAnalysisKind,
	MetricChatFilterMode,
	MetricConflictRule,
	MetricEntryKind,
	MetricPeriod,
	MetricRawItemStatus,
	MetricSourceKind,
	MetricSourceStatus,
	MetricSuggestionStatus,
	MetricTemplateKind,
	MetricsService,
	type BoardMetric as WireMetric,
	type MetricAlert as WireAlert,
	type MetricBoard as WireBoard,
	type MetricBoardSettings as WireSettings,
	type MetricChange as WireChange,
	type MetricFileVersion as WireFileVersion,
	type MetricNote as WireNote,
	type MetricSheetTemplate as WireSheetTemplate,
	type MetricPoint as WirePoint,
	type MetricSettings as WireMetricSettings,
	type MetricSource as WireSource,
	type MetricSuggestion as WireSuggestion,
	type MetricTemplate as WireTemplate,
} from "@achoo254/chat-proto/metrics";
import { MetricReadStatus } from "@achoo254/chat-proto/messages";
import { MediaKind, MediaService } from "@achoo254/chat-proto/media";
import { sha256Blob } from "@achoo254/chat-core";
import {
	MetricsError,
	type Aggregate,
	type AlertKind,
	type AnalysisKind,
	type Board,
	type BoardMetric,
	type BoardSettings,
	type Change,
	type ConflictRule,
	type EntryKind,
	type FileVersion,
	type FilterMode,
	type MetricPeriod as Period,
	type MetricSettings,
	type MetricsApi,
	type MetricsErrorKind,
	type Note,
	type Point,
	type RawStatus,
	type Source,
	type SourceKind,
	type SourceStatus,
	type Suggestion,
	type SuggestionStatus,
	type SheetTemplate,
	type Template,
	type TemplateKind,
	type ViewPeriod,
} from "./metrics-api.ts";

/** int64 fields below 2^53 by the API's ID convention (ADR 0001). */
function num(value: bigint): number {
	const n = Number(value);
	return Number.isSafeInteger(n) ? n : 0;
}

const ms = (seconds: bigint): number => num(seconds) * 1000;

const PERIODS: Readonly<Record<Period, MetricPeriod>> = {
	day: MetricPeriod.DAY,
	week: MetricPeriod.WEEK,
	month: MetricPeriod.MONTH,
	quarter: MetricPeriod.QUARTER,
	point: MetricPeriod.POINT,
};

function invert<K extends string, V extends number>(map: Readonly<Record<K, V>>): ReadonlyMap<V, K> {
	const out = new Map<V, K>();
	for (const key of Object.keys(map) as K[]) out.set(map[key], key);
	return out;
}

const PERIOD_NAMES = invert(PERIODS);
const AGGREGATES: Readonly<Record<Aggregate, MetricAggregate>> = { sum: MetricAggregate.SUM, last: MetricAggregate.LAST };
const AGGREGATE_NAMES = invert(AGGREGATES);
const RULES: Readonly<Record<ConflictRule, MetricConflictRule>> = { latest: MetricConflictRule.LATEST, prefer_source: MetricConflictRule.PREFER_SOURCE };
const RULE_NAMES = invert(RULES);
const KIND_NAMES = invert<SourceKind, MetricSourceKind>({
	chat: MetricSourceKind.CHAT,
	file: MetricSourceKind.FILE,
	webhook: MetricSourceKind.WEBHOOK,
	manual: MetricSourceKind.MANUAL,
});
const STATUS_NAMES = invert<SourceStatus, MetricSourceStatus>({ ok: MetricSourceStatus.OK, error: MetricSourceStatus.ERROR, silent: MetricSourceStatus.SILENT });
const FILTERS: Readonly<Record<FilterMode, MetricChatFilterMode>> = {
	bots: MetricChatFilterMode.BOTS,
	senders: MetricChatFilterMode.SENDERS,
	keyword: MetricChatFilterMode.KEYWORD,
};
const FILTER_NAMES = invert(FILTERS);
const RAW: Readonly<Record<RawStatus, MetricRawItemStatus>> = {
	read: MetricRawItemStatus.READ,
	unmatched: MetricRawItemStatus.UNMATCHED,
	ignored: MetricRawItemStatus.IGNORED,
	duplicate: MetricRawItemStatus.DUPLICATE,
};
const RAW_NAMES = invert(RAW);
const ALERT_NAMES = invert<AlertKind, MetricAlertKind>({
	silence: MetricAlertKind.SILENCE,
	swing: MetricAlertKind.SWING,
	template_error: MetricAlertKind.TEMPLATE_ERROR,
});
const SUGGESTIONS: Readonly<Record<SuggestionStatus, MetricSuggestionStatus>> = {
	new: MetricSuggestionStatus.NEW,
	watching: MetricSuggestionStatus.WATCHING,
	dismissed: MetricSuggestionStatus.DISMISSED,
};
const SUGGESTION_NAMES = invert(SUGGESTIONS);
const ANALYSES: Readonly<Record<AnalysisKind, MetricAnalysisKind>> = { week: MetricAnalysisKind.WEEK, month: MetricAnalysisKind.MONTH };
const ANALYSIS_NAMES = invert(ANALYSES);
const TEMPLATE_KIND_NAMES = invert<TemplateKind, MetricTemplateKind>({
	text: MetricTemplateKind.TEXT,
	sheet: MetricTemplateKind.SHEET,
	keys: MetricTemplateKind.KEYS,
});
const ENTRY_NAMES = invert<EntryKind, MetricEntryKind>({
	value: MetricEntryKind.VALUE,
	note: MetricEntryKind.NOTE,
	note_deleted: MetricEntryKind.NOTE_DELETED,
});

const toBoard = (b: WireBoard | undefined): Board => ({ id: num(b?.id ?? 0n), name: b?.name ?? "", paused: b?.paused ?? false, createdAt: ms(b?.createdAt ?? 0n) });

export function toSource(s: WireSource | undefined): Source {
	const chat = s?.config.case === "chat" ? s.config.value : undefined;
	const file = s?.config.case === "file" ? s.config.value : undefined;
	const webhook = s?.config.case === "webhook" ? s.config.value : undefined;
	return {
		id: num(s?.id ?? 0n),
		boardId: num(s?.boardId ?? 0n),
		kind: KIND_NAMES.get(s?.kind ?? MetricSourceKind.UNSPECIFIED) ?? "manual",
		name: s?.name ?? "",
		status: STATUS_NAMES.get(s?.status ?? MetricSourceStatus.UNSPECIFIED) ?? "ok",
		error: s?.error ?? "",
		paused: s?.paused ?? false,
		lastItemAt: ms(s?.lastItemAt ?? 0n),
		chatId: num(chat?.chatId ?? 0n),
		filter: {
			mode: FILTER_NAMES.get(chat?.filter?.mode ?? MetricChatFilterMode.BOTS) ?? "bots",
			senderIds: (chat?.filter?.senderIds ?? []).map(num),
			keyword: chat?.filter?.keyword ?? "",
		},
		backfillDays: chat?.backfillDays ?? 0,
		readOnNew: file?.readOnNew ?? false,
		webhookRotatedAt: ms(webhook?.rotatedAt ?? 0n),
		silenceDays: s?.silenceDays ?? 0,
		templateCount: s?.templateCount ?? 0,
		metricCount: s?.metricCount ?? 0,
		unmatchedCount: s?.unmatchedCount ?? 0,
	};
}

const toTemplate = (t: WireTemplate | undefined): Template => ({
	id: num(t?.id ?? 0n),
	sourceId: num(t?.sourceId ?? 0n),
	version: t?.version ?? 1,
	fields: (t?.fields ?? []).map((f) => ({ key: f.key, anchor: f.anchor, block: f.block, index: f.index, unit: f.unit, required: f.required })),
	createdAt: ms(t?.createdAt ?? 0n),
	kind: TEMPLATE_KIND_NAMES.get(t?.kind ?? MetricTemplateKind.TEXT) ?? "text",
	sheet: t?.sheet === undefined ? null : toSheetTemplate(t.sheet),
});

function toSheetTemplate(t: WireSheetTemplate): SheetTemplate {
	return {
		cells: t.cells.map((c) => ({ key: c.key, sheet: c.sheet, cell: c.cell, unit: c.unit })),
		tables: t.tables.map((tb) => ({
			sheet: tb.sheet,
			headerRow: tb.headerRow,
			dateHeader: tb.dateHeader,
			columns: tb.columns.map((c) => ({ key: c.key, header: c.header, unit: c.unit })),
		})),
	};
}

const wireSheet = (t: SheetTemplate) => ({
	cells: t.cells.map((c) => ({ ...c })),
	tables: t.tables.map((tb) => ({ ...tb, columns: tb.columns.map((c) => ({ ...c })) })),
});

const toVersion = (v: WireFileVersion | undefined): FileVersion => ({
	id: num(v?.id ?? 0n),
	fileName: v?.fileName ?? "",
	size: num(v?.size ?? 0n),
	uploadedAt: ms(v?.uploadedAt ?? 0n),
	status: RAW_NAMES.get(v?.status ?? MetricRawItemStatus.UNSPECIFIED) ?? null,
	missing: [...(v?.missing ?? [])],
});

const toNote = (n: WireNote | undefined): Note => ({
	id: num(n?.id ?? 0n),
	sourceId: num(n?.sourceId ?? 0n),
	metricId: num(n?.metricId ?? 0n),
	periodStart: n?.periodStart ?? "",
	text: n?.text ?? "",
	createdAt: ms(n?.createdAt ?? 0n),
});

/** MIME types of the files a file source reads, by extension (a browser may leave a CSV's empty). */
const SHEET_TYPES: Readonly<Record<string, string>> = {
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	csv: "text/csv",
};

/** Uploads a document now: one CreateUpload, its parts PUT in order, CompleteUpload. */
async function uploadDocument(transport: Transport, file: File): Promise<string> {
	const media = createClient(MediaService, transport);
	const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
	const created = await media.createUpload({
		kind: MediaKind.DOCUMENT,
		fileName: file.name,
		mimeType: file.type || (SHEET_TYPES[ext] ?? "application/octet-stream"),
		size: BigInt(file.size),
		fileHash: await sha256Blob(file),
	});
	const result = created.result;
	if (result.case === "existing") return result.value.fileId;
	if (result.case !== "upload") throw new ConnectError("CreateUpload returned nothing", Code.Internal);
	const session = result.value;
	const partSize = Number(session.partSize);
	const parts: { partNumber: number; etag: string }[] = [];
	for (const part of [...session.parts].sort((a, b) => a.partNumber - b.partNumber)) {
		const start = (part.partNumber - 1) * partSize;
		const response = await fetch(part.url, { method: "PUT", body: file.slice(start, start + partSize), credentials: "omit" });
		const etag = response.headers.get("ETag") ?? "";
		if (!response.ok || etag === "") throw new ConnectError(`upload failed (HTTP ${response.status})`, Code.Unavailable);
		parts.push({ partNumber: part.partNumber, etag });
	}
	const done = await media.completeUpload({ uploadId: session.uploadId, parts });
	if (done.media === undefined) throw new ConnectError("CompleteUpload returned no media", Code.Internal);
	return done.media.fileId;
}

function toSettings(s: WireMetricSettings | undefined): MetricSettings {
	return {
		name: s?.name ?? "",
		unit: s?.unit ?? "",
		period: PERIOD_NAMES.get(s?.period ?? MetricPeriod.MONTH) ?? "month",
		aggregate: AGGREGATE_NAMES.get(s?.aggregate ?? MetricAggregate.SUM) ?? "sum",
		conflictRule: RULE_NAMES.get(s?.conflictRule ?? MetricConflictRule.LATEST) ?? "latest",
		preferredSourceId: num(s?.preferredSourceId ?? 0n),
		target: s?.target ?? "",
		conflictThreshold: s?.conflictThreshold ?? "",
		swingThreshold: s?.swingThreshold ?? "",
		pinned: s?.pinned ?? false,
		sort: s?.sort ?? 0,
	};
}

export const toMetric = (m: WireMetric | undefined): BoardMetric => ({
	id: num(m?.id ?? 0n),
	boardId: num(m?.boardId ?? 0n),
	settings: toSettings(m?.settings),
	bindings: (m?.bindings ?? []).map((b) => ({ sourceId: num(b.sourceId), templateId: num(b.templateId), fieldKey: b.fieldKey })),
});

const toChange = (c: WireChange | undefined): Change => ({ available: c?.available ?? false, isNew: c?.isNew ?? false, percent: c?.percent ?? 0 });

const toAlert = (a: WireAlert) => ({
	id: num(a.id),
	boardId: num(a.boardId),
	kind: ALERT_NAMES.get(a.kind) ?? "swing",
	sourceId: num(a.sourceId),
	metricId: num(a.metricId),
	periodStart: ms(a.periodStart),
	openedAt: ms(a.openedAt),
	closedAt: ms(a.closedAt),
});

const toPoint = (p: WirePoint | undefined): Point => ({
	id: num(p?.id ?? 0n),
	metricId: num(p?.metricId ?? 0n),
	sourceId: num(p?.sourceId ?? 0n),
	rawItemId: num(p?.rawItemId ?? 0n),
	periodStart: ms(p?.periodStart ?? 0n),
	value: p?.value ?? "",
	manual: p?.manual ?? false,
	originDeleted: p?.originDeleted ?? false,
	conflict: p?.conflict ?? false,
	readAt: ms(p?.readAt ?? 0n),
	chatId: num(p?.chatId ?? 0n),
	seq: num(p?.seq ?? 0n),
});

const toBoardSettings = (s: WireSettings | undefined): BoardSettings => ({
	alertPush: s?.alertPush ?? true,
	silenceAlerts: s?.silenceAlerts ?? true,
	analysisWeekly: s?.analysisWeekly ?? true,
	analysisMonthly: s?.analysisMonthly ?? true,
	analysisToChat: s?.analysisToChat ?? true,
	paused: s?.paused ?? false,
	analysisRequestedAt: ms(s?.analysisRequestedAt ?? 0n),
});

const toSuggestion = (s: WireSuggestion | undefined): Suggestion => ({
	id: num(s?.id ?? 0n),
	text: s?.text ?? "",
	status: SUGGESTION_NAMES.get(s?.status ?? MetricSuggestionStatus.NEW) ?? "new",
	statusAt: ms(s?.statusAt ?? 0n),
});

function wireSettings(s: MetricSettings) {
	return {
		name: s.name,
		unit: s.unit,
		period: PERIODS[s.period],
		aggregate: AGGREGATES[s.aggregate],
		conflictRule: RULES[s.conflictRule],
		preferredSourceId: BigInt(s.preferredSourceId),
		target: s.target,
		conflictThreshold: s.conflictThreshold,
		swingThreshold: s.swingThreshold,
		pinned: s.pinned,
		sort: s.sort,
	};
}

const WORDS: readonly (readonly [string, MetricsErrorKind])[] = [
	["metrics_disabled", "disabled"],
	["metrics_not_found", "not-found"],
	["metrics_op_reused", "op-reused"],
	["metrics_invalid", "invalid"],
	["metrics_limit", "limit"],
];

/** The MetricsError of a failed call. */
export function metricsError(err: unknown): MetricsError {
	if (err instanceof MetricsError) return err;
	const e = ConnectError.from(err);
	for (const [word, kind] of WORDS) {
		if (e.rawMessage.startsWith(word)) return new MetricsError(kind, e.rawMessage);
	}
	if (e.code === Code.Canceled) return new MetricsError("canceled");
	if (e.code === Code.Unavailable || e.code === Code.DeadlineExceeded || (e.code === Code.Unknown && e.cause instanceof TypeError)) {
		return new MetricsError("network");
	}
	return new MetricsError("other", e.rawMessage);
}

async function call<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		throw metricsError(err);
	}
}

const view = (v: ViewPeriod): MetricPeriod => PERIODS[v];

function createMetricsClient(transport: Transport): MetricsApi {
	const c = createClient(MetricsService, transport);
	return {
		status: () => call(async () => (await c.getMetricsStatus({})).enabled),
		boards: () => call(async () => (await c.listMetricBoards({})).boards.map(toBoard)),
		createBoard: (name, opId) => call(async () => toBoard((await c.createMetricBoard({ name, opId })).board)),
		renameBoard: (boardId, name) => call(async () => toBoard((await c.renameMetricBoard({ boardId: BigInt(boardId), name })).board)),
		deleteBoard: (boardId) =>
			call(async () => {
				await c.deleteMetricBoard({ boardId: BigInt(boardId) });
			}),
		settings: (boardId) => call(async () => toBoardSettings((await c.getMetricBoardSettings({ boardId: BigInt(boardId) })).settings)),
		saveSettings: (boardId, s) =>
			call(async () =>
				toBoardSettings(
					(
						await c.updateMetricBoardSettings({
							boardId: BigInt(boardId),
							settings: {
								alertPush: s.alertPush,
								silenceAlerts: s.silenceAlerts,
								analysisWeekly: s.analysisWeekly,
								analysisMonthly: s.analysisMonthly,
								analysisToChat: s.analysisToChat,
								paused: s.paused,
							},
						})
					).settings,
				),
			),
		requestAnalysis: (boardId) => call(async () => toBoardSettings((await c.requestMetricAnalysis({ boardId: BigInt(boardId) })).settings)),

		sources: (boardId) => call(async () => (await c.listMetricSources({ boardId: BigInt(boardId) })).sources.map(toSource)),
		createChatSource: (s, opId) =>
			call(async () =>
				toSource(
					(
						await c.createMetricSource({
							boardId: BigInt(s.boardId),
							name: s.name,
							opId,
							config: {
								case: "chat",
								value: {
									chatId: BigInt(s.chatId),
									backfillDays: s.backfillDays,
									filter: { mode: FILTERS[s.filter.mode], senderIds: s.filter.senderIds.map((id) => BigInt(id)), keyword: s.filter.keyword },
								},
							},
						})
					).source,
				),
			),
		setSourcePaused: (sourceId, paused) => call(async () => toSource((await c.setMetricSourcePaused({ sourceId: BigInt(sourceId), paused })).source)),
		deleteSource: (sourceId) =>
			call(async () => {
				await c.deleteMetricSource({ sourceId: BigInt(sourceId) });
			}),
		templates: (sourceId) => call(async () => (await c.listMetricTemplates({ sourceId: BigInt(sourceId) })).templates.map(toTemplate)),
		createTemplate: (sourceId, seq, marks, opId) =>
			call(async () =>
				toTemplate(
					(await c.createMetricTemplate({ sourceId: BigInt(sourceId), seq: BigInt(seq), marks: marks.map((m) => ({ ...m })), opId })).template,
				),
			),
		rawItems: (sourceId, status, beforeId) =>
			call(async () => {
				const r = await c.listMetricRawItems({
					sourceId: BigInt(sourceId),
					status: status === "" ? MetricRawItemStatus.UNSPECIFIED : RAW[status],
					beforeId: BigInt(beforeId),
				});
				return {
					more: r.hasMore,
					items: r.items.map((i) => ({
						id: num(i.id),
						chatId: num(i.chatId),
						seq: num(i.seq),
						receivedAt: ms(i.receivedAt),
						status: RAW_NAMES.get(i.status) ?? "ignored",
						error: i.error,
						missingAnchors: [...i.missingAnchors],
						originDeleted: i.originDeleted,
						points: i.points,
					})),
				};
			}),
		sourceChats: () =>
			call(async () =>
				(await c.listMetricSourceChats({})).chats.map((x) => ({
					chatId: num(x.chatId),
					sourceId: num(x.sourceId),
					boardId: num(x.boardId),
					sourceName: x.sourceName,
					boardName: x.boardName,
					paused: x.paused,
				})),
			),
		messageReads: (chatId, seqs) =>
			call(async () =>
				(await c.getMetricMessageReads({ chatId: BigInt(chatId), seqs: seqs.map((s) => BigInt(s)) })).reads.map((r) => ({
					seq: num(r.seq),
					status: r.read?.status === MetricReadStatus.UNMATCHED ? ("unmatched" as const) : ("read" as const),
					points: r.read?.points ?? 0,
				})),
			),

		metrics: (boardId) => call(async () => (await c.listBoardMetrics({ boardId: BigInt(boardId) })).metrics.map(toMetric)),
		createMetric: (boardId, s, opId) => call(async () => toMetric((await c.createBoardMetric({ boardId: BigInt(boardId), settings: wireSettings(s), opId })).metric)),
		updateMetric: (metricId, s) => call(async () => toMetric((await c.updateBoardMetric({ metricId: BigInt(metricId), settings: wireSettings(s) })).metric)),
		deleteMetric: (metricId) =>
			call(async () => {
				await c.deleteBoardMetric({ metricId: BigInt(metricId) });
			}),
		bind: (metricId, b) =>
			call(async () =>
				toMetric(
					(
						await c.setMetricBinding({
							metricId: BigInt(metricId),
							binding: { sourceId: BigInt(b.sourceId), templateId: BigInt(b.templateId), fieldKey: b.fieldKey },
						})
					).metric,
				),
			),
		unbind: (metricId, sourceId) => call(async () => toMetric((await c.deleteMetricBinding({ metricId: BigInt(metricId), sourceId: BigInt(sourceId) })).metric)),
		reorder: (boardId, ids) => call(async () => (await c.reorderBoardMetrics({ boardId: BigInt(boardId), metricIds: ids.map((id) => BigInt(id)) })).metrics.map(toMetric)),

		overview: (boardId, v, date) =>
			call(async () => {
				const r = await c.getMetricOverview({ boardId: BigInt(boardId), view: view(v), date });
				return {
					rows: r.rows.map((row) => ({
						metric: toMetric(row.metric),
						period: PERIOD_NAMES.get(row.period) ?? "month",
						periodStart: row.periodStart,
						value: row.value,
						previous: toChange(row.previous),
						yearAgo: toChange(row.yearAgo),
						yearToDate: row.yearToDate,
						targetPercent: row.hasTargetPercent ? row.targetPercent : null,
						conflict: row.conflict,
						sources: row.sources.map((s) => ({ sourceId: num(s.sourceId), value: s.value })),
					})),
					alerts: r.alerts.map(toAlert),
				};
			}),
		series: (metricId, v, date) =>
			call(async () => {
				const r = await c.getMetricSeries({ metricId: BigInt(metricId), view: view(v), date });
				const points = (list: typeof r.current) => list.map((p) => ({ periodStart: p.periodStart, value: p.value }));
				return {
					period: PERIOD_NAMES.get(r.period) ?? "month",
					periodStart: r.periodStart,
					previousStart: r.previousStart,
					current: points(r.current),
					previous: points(r.previous),
				};
			}),
		points: (f) =>
			call(async () => {
				const r = await c.listMetricPoints({
					boardId: BigInt(f.boardId),
					metricId: BigInt(f.metricId),
					sourceId: BigInt(f.sourceId),
					conflictsOnly: f.conflictsOnly,
					manualOnly: f.manualOnly,
					beforeId: BigInt(f.beforeId),
				});
				return { items: r.points.map(toPoint), more: r.hasMore };
			}),
		setPoint: (metricId, sourceId, date, value) =>
			call(async () => toPoint((await c.setMetricPoint({ metricId: BigInt(metricId), sourceId: BigInt(sourceId), date, value })).point)),
		pointEdits: (pointId) =>
			call(async () =>
				(await c.listMetricPointEdits({ pointId: BigInt(pointId) })).edits.map((e) => ({
					oldValue: e.oldValue,
					newValue: e.newValue,
					at: ms(e.at),
					byUser: num(e.editedByUserId),
					bySource: num(e.editedBySourceId),
				})),
			),
		alerts: (boardId, includeClosed) => call(async () => (await c.listMetricAlerts({ boardId: BigInt(boardId), includeClosed })).alerts.map(toAlert)),

		analyses: (boardId, kind) =>
			call(async () =>
				(await c.listMetricAnalyses({ boardId: BigInt(boardId), kind: kind === "" ? MetricAnalysisKind.UNSPECIFIED : ANALYSES[kind] })).analyses.map((a) => ({
					id: num(a.id),
					kind: ANALYSIS_NAMES.get(a.kind) ?? "month",
					periodStart: a.periodStart,
					kbDocumentId: a.kbDocumentId,
					sourcesUsed: a.sourcesUsed.map(num),
					createdAt: ms(a.createdAt),
					suggestions: a.suggestions.map(toSuggestion),
					needsReview: a.needsReview,
				})),
			),
		setSuggestionStatus: (suggestionId, status) =>
			call(async () => toSuggestion((await c.setMetricSuggestionStatus({ suggestionId: BigInt(suggestionId), status: SUGGESTIONS[status] })).suggestion)),

		createFeedSource: (s, opId) =>
			call(async () => {
				const base = { boardId: BigInt(s.boardId), name: s.name, opId, silenceDays: s.silenceDays };
				const r = await c.createMetricSource(
					s.kind === "file"
						? { ...base, config: { case: "file", value: { readOnNew: s.readOnNew } } }
						: s.kind === "webhook"
							? { ...base, config: { case: "webhook", value: {} } }
							: { ...base, config: { case: "manual", value: {} } },
				);
				return { source: toSource(r.source), webhookUrl: r.webhookUrl };
			}),
		uploadFile: (file) => call(() => uploadDocument(transport, file)),
		addFileVersion: (sourceId, fileId) => call(async () => toVersion((await c.addMetricFileVersion({ sourceId: BigInt(sourceId), fileId })).version)),
		fileVersions: (sourceId) => call(async () => (await c.listMetricFileVersions({ sourceId: BigInt(sourceId) })).versions.map(toVersion)),
		readFileVersion: (sourceId, versionId) =>
			call(async () => toVersion((await c.readMetricFileVersion({ sourceId: BigInt(sourceId), versionId: BigInt(versionId) })).version)),
		createSheetTemplate: (sourceId, sheet, opId) =>
			call(async () => toTemplate((await c.createMetricSheetTemplate({ sourceId: BigInt(sourceId), sheet: wireSheet(sheet), opId })).template)),
		previewSheet: (sourceId, versionId, sheet) =>
			call(async () => {
				const r = await c.previewMetricSheetTemplate({ sourceId: BigInt(sourceId), versionId: BigInt(versionId), sheet: wireSheet(sheet) });
				return {
					status: RAW_NAMES.get(r.status) ?? "unmatched",
					values: r.values.map((v) => ({ key: v.key, value: v.value, unit: v.unit, periodStart: v.periodStart, cell: v.cell })),
					missing: [...r.missing],
				};
			}),
		fileView: (sourceId, rawItemId, versionId, sheet) =>
			call(async () => {
				const r = await c.getMetricFileView({ sourceId: BigInt(sourceId), rawItemId: BigInt(rawItemId), versionId: BigInt(versionId), sheet });
				return {
					versionId: num(r.versionId),
					fileName: r.fileName,
					uploadedAt: ms(r.uploadedAt),
					sheets: [...r.sheets],
					sheet: r.sheet,
					rows: r.rows.map((row) => [...row.cells]),
					highlight: [...r.highlight],
				};
			}),

		webhook: (sourceId) =>
			call(async () => {
				const r = await c.getMetricWebhook({ sourceId: BigInt(sourceId) });
				return { url: r.url, rotatedAt: ms(r.rotatedAt) };
			}),
		rotateWebhook: (sourceId) => call(async () => (await c.rotateMetricWebhook({ sourceId: BigInt(sourceId) })).url),
		createKeysTemplate: (sourceId, fields, opId) =>
			call(async () => toTemplate((await c.createMetricKeysTemplate({ sourceId: BigInt(sourceId), fields: fields.map((f) => ({ ...f })), opId })).template)),
		createTextTemplate: (sourceId, sample, marks, opId) =>
			call(async () =>
				toTemplate((await c.createMetricTextTemplate({ sourceId: BigInt(sourceId), sample, marks: marks.map((m) => ({ ...m })), opId })).template),
			),
		deadLetters: (sourceId) =>
			call(async () =>
				(await c.listMetricWebhookDeadLetters({ sourceId: BigInt(sourceId) })).deadLetters.map((d) => ({
					id: num(d.id),
					receivedAt: ms(d.receivedAt),
					status: d.status,
					reason: d.reason,
					detail: d.detail,
					body: d.body,
					truncated: d.truncated,
				})),
			),

		addNote: (sourceId, metricId, date, text) =>
			call(async () => toNote((await c.addMetricNote({ sourceId: BigInt(sourceId), metricId: BigInt(metricId), date, text })).note)),
		deleteNote: (noteId) =>
			call(async () => {
				await c.deleteMetricNote({ noteId: BigInt(noteId) });
			}),
		notes: (boardId) => call(async () => (await c.listMetricNotes({ boardId: BigInt(boardId) })).notes.map(toNote)),
		entries: (boardId) =>
			call(async () =>
				(await c.listMetricEntries({ boardId: BigInt(boardId) })).entries.map((e) => ({
					id: num(e.id),
					sourceId: num(e.sourceId),
					metricId: num(e.metricId),
					periodStart: e.periodStart,
					kind: ENTRY_NAMES.get(e.kind) ?? "value",
					value: e.value,
					noteId: num(e.noteId),
					at: ms(e.at),
				})),
			),
	};
}

const clients = new WeakMap<Transport, MetricsApi>();

/** The MetricsApi of a transport, made once. */
export function metricsClient(transport: Transport): MetricsApi {
	let client = clients.get(transport);
	if (client === undefined) {
		client = createMetricsClient(transport);
		clients.set(transport, client);
	}
	return client;
}
