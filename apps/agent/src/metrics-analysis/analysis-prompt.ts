// The prompt and the answer's shape of a metric board analysis (ADR 0036).
// The AI reads the board only through the metrics_* tools (numbers and
// names, never a message); it writes Vietnamese Markdown, short suggestions
// each with its reason, and which sources it used or found missing. Every
// number it writes is checked against what the tools returned
// (numbers-check.ts) before anything is posted.
import { z } from "zod";
import type { AnalysisJob } from "./schedule.ts";

/** Bounds of an answer, inside the server's (PostMetricsAnalysis). */
export const MARKDOWN_MAX_CHARS = 12_000;
export const SUGGESTIONS_MAX = 10;
const SUGGESTION_MAX_CHARS = 300;
const REASON_MAX_CHARS = 400;

const line = (max: number) =>
	z
		.string()
		.transform((v) => v.replace(/\s+/g, " ").trim())
		.refine((v) => v !== "", "must not be empty")
		.refine((v) => [...v].length <= max, `must be at most ${max} characters`);

export const analysisAnswer = z.object({
	markdown: z
		.string()
		.transform((v) => v.replace(/\r\n?/g, "\n").trim())
		.refine((v) => v !== "", "must not be empty")
		.refine((v) => [...v].length <= MARKDOWN_MAX_CHARS, `must be at most ${MARKDOWN_MAX_CHARS} characters`)
		.refine((v) => !/[^\P{Cc}\n\t]/u.test(v), "must not hold control characters"),
	suggestions: z
		.array(z.object({ text: line(SUGGESTION_MAX_CHARS), reason: line(REASON_MAX_CHARS) }))
		.max(SUGGESTIONS_MAX, `must hold at most ${SUGGESTIONS_MAX} suggestions`),
	sources_used: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).max(50),
	sources_missing: z.array(line(120)).max(50),
});

export type AnalysisAnswer = z.infer<typeof analysisAnswer>;

/** A suggestion as the board keeps it: the idea and why. */
export function suggestionText(s: { text: string; reason: string }): string {
	return `${s.text} (Lý do: ${s.reason})`;
}

const KIND_WORDS = { week: "tuần", month: "tháng" } as const;

/** The prompt of one analysis; `tools` are the names the turn may call. */
export function analysisPrompt(job: AnalysisJob, tools: readonly string[]): string {
	const kind = KIND_WORDS[job.kind];
	const name = (suffix: string) => tools.find((t) => t.endsWith(suffix)) ?? suffix;
	return [
		`Bạn phân tích bảng số liệu "${job.boardName}" (board_id ${job.boardId}) cho ${kind} từ ${job.periodStart} đến ${job.periodEnd}, so với ${kind} trước (${job.previousStart} đến ${job.previousEnd}).`,
		`Chỉ đọc dữ liệu bằng các tool: ${tools.join(", ")}. Gọi ${name("metrics_boards")} để biết chỉ số và nguồn, ${name("metrics_series")} với board_id ${job.boardId}, from ${job.previousStart}, to ${job.periodEnd}, rồi ${name("metrics_alerts")} và ${name("metrics_suggestions")} (status dismissed) của bảng này.`,
		"",
		"Viết bằng tiếng Việt, ngắn gọn, Markdown:",
		"- Xu hướng chính của từng chỉ số, bất thường, so với mục tiêu (nếu có) và so với kỳ trước.",
		"- Nêu nguồn đã dùng và nguồn thiếu số liệu trong kỳ (nguồn im lặng, cảnh báo đang mở).",
		"- Ghi chú tay của người dùng là ngữ cảnh, không phải số liệu.",
		"",
		"Luật về con số, bắt buộc:",
		"- Chỉ viết con số có trong kết quả tool, hoặc chênh lệch và phần trăm giữa hai số của cùng một chỉ số (kỳ này so kỳ trước, so mục tiêu).",
		"- Không tự cộng, không ước lượng, không đổi đơn vị, không bịa số. Thiếu số thì nói là thiếu.",
		"- Không viết id, mã hay số kỹ thuật vào bài.",
		"",
		`Đề xuất: tối đa ${SUGGESTIONS_MAX} ý ngắn, mỗi ý có lý do dựa trên số liệu. Không lặp lại ý người dùng đã bỏ qua (status dismissed) hay ý đang theo dõi.`,
		"",
		"Trả lời đúng một đối tượng JSON, không gì khác:",
		'{"markdown": "<bài phân tích>", "suggestions": [{"text": "<đề xuất>", "reason": "<lý do>"}], "sources_used": [<id nguồn đã dùng>], "sources_missing": ["<tên nguồn thiếu số>"]}',
	].join("\n");
}

/** The prompt again, after numbers of the first answer matched nothing the tools returned. */
export function numbersRetryPrompt(first: string, unknown: readonly string[]): string {
	return `${first}\n\nLần trước bài có những con số không có trong kết quả tool: ${unknown.slice(0, 20).join(", ")}. Đọc lại bằng tool và viết lại, chỉ dùng số có trong kết quả tool hoặc chênh lệch, phần trăm giữa hai số của cùng một chỉ số.`;
}
