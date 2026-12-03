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
	MetricPeriod,
	MetricRawItemStatus,
	MetricSourceKind,
	MetricSourceStatus,
	MetricSuggestionStatus,
	MetricsService,
	type BoardMetric as WireMetric,
	type MetricAlert as WireAlert,
	type MetricBoard as WireBoard,
	type MetricBoardSettings as WireSettings,
	type MetricChange as WireChange,
	type MetricPoint as WirePoint,
	type MetricSettings as WireMetricSettings,
	type MetricSource as WireSource,
	type MetricSuggestion as WireSuggestion,
	type MetricTemplate as WireTemplate,
} from "@achoo254/chat-proto/metrics";
import { MetricReadStatus } from "@achoo254/chat-proto/messages";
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
	type FilterMode,
	type MetricPeriod as Period,
	type MetricSettings,
	type MetricsApi,
	type MetricsErrorKind,
	type Point,
	type RawStatus,
	type Source,
	type SourceKind,
	type SourceStatus,
	type Suggestion,
	type SuggestionStatus,
	type Template,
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

const toBoard = (b: WireBoard | undefined): Board => ({ id: num(b?.id ?? 0n), name: b?.name ?? "", paused: b?.paused ?? false, createdAt: ms(b?.createdAt ?? 0n) });

export function toSource(s: WireSource | undefined): Source {
	const chat = s?.config.case === "chat" ? s.config.value : undefined;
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
});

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
				})),
			),
		setSuggestionStatus: (suggestionId, status) =>
			call(async () => toSuggestion((await c.setMetricSuggestionStatus({ suggestionId: BigInt(suggestionId), status: SUGGESTIONS[status] })).suggestion)),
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
