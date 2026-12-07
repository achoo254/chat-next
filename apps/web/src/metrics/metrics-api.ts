// What the metric boards screens (ADR 0036) work with, apart from the wire:
// metrics-client.ts turns MetricsService answers into these. Times are Unix
// milliseconds (0: none); values are canonical decimal strings ("-1234.5").

export type MetricsErrorKind = "disabled" | "not-found" | "invalid" | "limit" | "op-reused" | "network" | "canceled" | "other";

export class MetricsError extends Error {
	constructor(
		readonly kind: MetricsErrorKind,
		message: string = kind,
	) {
		super(message);
		this.name = "MetricsError";
	}
}

export type MetricPeriod = "day" | "week" | "month" | "quarter" | "point";
export type ViewPeriod = "day" | "week" | "month" | "quarter";
export type Aggregate = "sum" | "last";
export type ConflictRule = "latest" | "prefer_source";
export type SourceStatus = "ok" | "error" | "silent";
export type FilterMode = "bots" | "senders" | "keyword";
export type RawStatus = "read" | "unmatched" | "ignored" | "duplicate";
export type AlertKind = "silence" | "swing" | "template_error";
export type SuggestionStatus = "new" | "watching" | "dismissed";
export type AnalysisKind = "week" | "month";

export interface Board {
	readonly id: number;
	readonly name: string;
	readonly paused: boolean;
	readonly createdAt: number;
}

export interface ChatFilter {
	readonly mode: FilterMode;
	readonly senderIds: readonly number[];
	readonly keyword: string;
}

/** A chat group a board reads, through its filter. */
export interface Source {
	readonly id: number;
	readonly boardId: number;
	readonly name: string;
	readonly status: SourceStatus;
	/** A code word (chat_unavailable) when status is error. */
	readonly error: string;
	readonly paused: boolean;
	readonly lastItemAt: number;
	/** The chat, its filter and the history read at creation. */
	readonly chatId: number;
	readonly filter: ChatFilter;
	readonly backfillDays: number;
	readonly templateCount: number;
	readonly metricCount: number;
	readonly unmatchedCount: number;
}

export interface NewChatSource {
	readonly boardId: number;
	readonly name: string;
	readonly chatId: number;
	readonly filter: ChatFilter;
	readonly backfillDays: number;
}

export interface TemplateField {
	readonly key: string;
	readonly anchor: string;
	readonly block: string;
	readonly index: number;
	readonly unit: string;
	readonly required: boolean;
}

export interface Template {
	readonly id: number;
	readonly sourceId: number;
	readonly version: number;
	readonly fields: readonly TemplateField[];
	readonly createdAt: number;
}

export interface Mark {
	readonly key: string;
	readonly start: number;
	readonly end: number;
}

export interface MetricSettings {
	readonly name: string;
	readonly unit: string;
	readonly period: MetricPeriod;
	readonly aggregate: Aggregate;
	readonly conflictRule: ConflictRule;
	readonly preferredSourceId: number;
	/** "" when none. */
	readonly target: string;
	readonly conflictThreshold: string;
	readonly swingThreshold: string;
	readonly pinned: boolean;
	readonly sort: number;
}

export interface Binding {
	readonly sourceId: number;
	readonly templateId: number;
	readonly fieldKey: string;
}

export interface BoardMetric {
	readonly id: number;
	readonly boardId: number;
	readonly settings: MetricSettings;
	readonly bindings: readonly Binding[];
}

export interface Change {
	readonly available: boolean;
	/** The earlier value is 0: "new", never a percentage. */
	readonly isNew: boolean;
	readonly percent: number;
}

export interface OverviewRow {
	readonly metric: BoardMetric;
	readonly period: MetricPeriod;
	/** YYYY-MM-DD. */
	readonly periodStart: string;
	/** "" when the period holds no value. */
	readonly value: string;
	readonly previous: Change;
	readonly yearAgo: Change;
	readonly yearToDate: string;
	readonly targetPercent: number | null;
	readonly conflict: boolean;
	readonly sources: readonly { readonly sourceId: number; readonly value: string }[];
}

export interface Alert {
	readonly id: number;
	readonly boardId: number;
	readonly kind: AlertKind;
	readonly sourceId: number;
	readonly metricId: number;
	readonly periodStart: number;
	readonly openedAt: number;
	readonly closedAt: number;
}

export interface Overview {
	readonly rows: readonly OverviewRow[];
	readonly alerts: readonly Alert[];
}

export interface Point {
	readonly id: number;
	readonly metricId: number;
	readonly sourceId: number;
	readonly rawItemId: number;
	readonly periodStart: number;
	readonly value: string;
	readonly manual: boolean;
	readonly originDeleted: boolean;
	readonly conflict: boolean;
	readonly readAt: number;
	/** The message it was read from; 0 when typed by hand. */
	readonly chatId: number;
	readonly seq: number;
}

export interface PointFilter {
	readonly boardId: number;
	readonly metricId: number;
	readonly sourceId: number;
	readonly conflictsOnly: boolean;
	readonly manualOnly: boolean;
	readonly beforeId: number;
}

export interface PointEdit {
	readonly oldValue: string;
	readonly newValue: string;
	readonly at: number;
	readonly byUser: number;
	readonly bySource: number;
}

export interface RawItem {
	readonly id: number;
	readonly chatId: number;
	readonly seq: number;
	readonly receivedAt: number;
	readonly status: RawStatus;
	readonly error: string;
	readonly missingAnchors: readonly string[];
	readonly originDeleted: boolean;
	readonly points: number;
}

export interface BoardSettings {
	readonly alertPush: boolean;
	readonly silenceAlerts: boolean;
	readonly analysisWeekly: boolean;
	readonly analysisMonthly: boolean;
	readonly analysisToChat: boolean;
	readonly paused: boolean;
	/** Read only. */
	readonly analysisRequestedAt: number;
}

export interface SourceChat {
	readonly chatId: number;
	readonly sourceId: number;
	readonly boardId: number;
	readonly sourceName: string;
	readonly boardName: string;
	readonly paused: boolean;
}

export interface MessageRead {
	readonly seq: number;
	readonly status: "read" | "unmatched";
	readonly points: number;
}

export interface SeriesPoint {
	/** YYYY-MM-DD. */
	readonly periodStart: string;
	readonly value: string;
}

export interface Series {
	readonly period: MetricPeriod;
	readonly periodStart: string;
	readonly previousStart: string;
	readonly current: readonly SeriesPoint[];
	readonly previous: readonly SeriesPoint[];
}

export interface Suggestion {
	readonly id: number;
	readonly text: string;
	readonly status: SuggestionStatus;
	readonly statusAt: number;
}

export interface Analysis {
	readonly id: number;
	readonly kind: AnalysisKind;
	readonly periodStart: string;
	readonly kbDocumentId: string;
	readonly sourcesUsed: readonly number[];
	readonly createdAt: number;
	readonly suggestions: readonly Suggestion[];
	/** A number of the text matched no figure the AI read («cần xem»). */
	readonly needsReview: boolean;
}

export interface Page<T> {
	readonly items: readonly T[];
	readonly more: boolean;
}

export interface MetricsApi {
	status(): Promise<boolean>;
	boards(): Promise<readonly Board[]>;
	createBoard(name: string, opId: string): Promise<Board>;
	renameBoard(boardId: number, name: string): Promise<Board>;
	deleteBoard(boardId: number): Promise<void>;
	settings(boardId: number): Promise<BoardSettings>;
	saveSettings(boardId: number, settings: BoardSettings): Promise<BoardSettings>;
	requestAnalysis(boardId: number): Promise<BoardSettings>;

	sources(boardId: number): Promise<readonly Source[]>;
	createChatSource(source: NewChatSource, opId: string): Promise<Source>;
	setSourcePaused(sourceId: number, paused: boolean): Promise<Source>;
	deleteSource(sourceId: number): Promise<void>;
	templates(sourceId: number): Promise<readonly Template[]>;
	createTemplate(sourceId: number, seq: number, marks: readonly Mark[], opId: string): Promise<Template>;
	rawItems(sourceId: number, status: RawStatus | "", beforeId: number): Promise<Page<RawItem>>;
	sourceChats(): Promise<readonly SourceChat[]>;
	messageReads(chatId: number, seqs: readonly number[]): Promise<readonly MessageRead[]>;

	metrics(boardId: number): Promise<readonly BoardMetric[]>;
	createMetric(boardId: number, settings: MetricSettings, opId: string): Promise<BoardMetric>;
	updateMetric(metricId: number, settings: MetricSettings): Promise<BoardMetric>;
	deleteMetric(metricId: number): Promise<void>;
	bind(metricId: number, binding: Binding): Promise<BoardMetric>;
	unbind(metricId: number, sourceId: number): Promise<BoardMetric>;
	reorder(boardId: number, metricIds: readonly number[]): Promise<readonly BoardMetric[]>;

	overview(boardId: number, view: ViewPeriod, date: string): Promise<Overview>;
	series(metricId: number, view: ViewPeriod, date: string): Promise<Series>;
	points(filter: PointFilter): Promise<Page<Point>>;
	setPoint(metricId: number, sourceId: number, date: string, value: string): Promise<Point>;
	pointEdits(pointId: number): Promise<readonly PointEdit[]>;
	alerts(boardId: number, includeClosed: boolean): Promise<readonly Alert[]>;

	analyses(boardId: number, kind: AnalysisKind | ""): Promise<readonly Analysis[]>;
	setSuggestionStatus(suggestionId: number, status: SuggestionStatus): Promise<Suggestion>;
}
