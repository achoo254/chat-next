// The one shape of a stored reply analysis (ChatAnalysis.result_json): the
// machine checks the AI's answer against it before storing
// (apps/agent/src/reply-assistant/analysis-schema.ts), the clients read it
// back (apps/web/src/messaging/data/reply-analysis.ts). The server only checks
// that it is a JSON object of at most 64 KiB. Types only: nothing here ships.
// An optional key may be absent; `undefined` is allowed as JSON drops it.

/** Who asks. `user_id` is the chat user id as decimal digits. */
export interface ReplyAnalysisAsker {
	user_id?: string | undefined;
	name: string;
	/** A short label of who they are to the owner: role, team, project. */
	role: string;
	projects?: string[] | undefined;
	summary?: string | undefined;
}

export interface ReplyAnalysisIntent {
	/** What they ask for. */
	need: string;
	/** What they mean beyond the words; "" when nothing. */
	subtext: string;
}

export interface ReplyAnalysisContext {
	summary: string;
	/** What the private chat with them says about it. */
	dm?: string | undefined;
	/** What the groups shared with them say about it. */
	groups?: string | undefined;
}

export interface ReplyAnalysisFact {
	text: string;
	/** Where it was read: chat, kb, hanhtrinh, localman (older results may name gitlab, onedash…). */
	source: string;
	/** What was read: an MR, a file, a message seq, a note title. */
	ref?: string | undefined;
	/** An http(s) link to it. */
	url?: string | undefined;
}

export interface ReplyAnalysisDraft {
	text: string;
	/** Short, detailed, putting off… */
	tone: string;
}

export interface ReplyAnalysisOpenItem {
	/** The chat user id as decimal digits. */
	user_id: string;
	text: string;
	/** "owner_owes" or "they_owe". */
	direction: string;
	/** ISO 8601 date or date-time. */
	due_at?: string | undefined;
}

/**
 * What only a project's repository can tell (its code, logs, history): a
 * prompt the owner copies to the AI working in that repository, and pastes
 * its answer back (ChatAnalyze.context).
 */
export interface ReplyAnalysisRepoPrompt {
	/** The project as the chat names it; "" when it does not. */
	project: string;
	/** Why the answer needs it, in one sentence. */
	why: string;
	/** The prompt itself, complete on its own: it reaches an AI with none of this chat. */
	prompt: string;
}

export interface ReplyAnalysisJson {
	asker: ReplyAnalysisAsker;
	intent: ReplyAnalysisIntent;
	context: ReplyAnalysisContext;
	facts: ReplyAnalysisFact[];
	/** Sources the run could not use (missing, not connected, failing). */
	missing_sources: string[];
	drafts: ReplyAnalysisDraft[];
	/** The seq of the message the drafts answer. */
	reply_to_seq?: number | undefined;
	open_items: ReplyAnalysisOpenItem[];
	/** Set when the reply needs what only a project's repository holds. */
	repo_prompt?: ReplyAnalysisRepoPrompt | undefined;
	/** What the owner pasted back for this run (ChatAnalyze.context), as it was given. */
	pasted_context?: string | undefined;
}

export const REPLY_ANALYSIS_MAX_FACTS = 12;
export const REPLY_ANALYSIS_MIN_DRAFTS = 2;
export const REPLY_ANALYSIS_MAX_DRAFTS = 3;
/** Characters of ChatAnalyze.context, and of pasted_context. */
export const REPLY_ANALYSIS_MAX_CONTEXT = 8000;
/** Characters of a repo prompt. */
export const REPLY_ANALYSIS_MAX_REPO_PROMPT = 4000;
