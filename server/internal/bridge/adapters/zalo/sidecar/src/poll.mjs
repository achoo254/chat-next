// Polls of a Zalo group, and the mentions of a group message. zca-js 2.3.0 has one request for each
// poll action, all on <zpwServiceMap.group[0]>:
//   getPollDetail(pollId)                POST /api/poll/detail   the question, the answers and their votes
//   votePoll(pollId, optionIds)          GET  /api/poll/vote     the owner's answers; [] takes the vote back
//   lockPoll(pollId)                     POST /api/poll/end      closes a poll the owner created
//   createPoll(options, groupId)         POST /api/poll/create   a new poll in a group, answered with its detail
// A poll is posted into the group as a message of type "group.poll" whose content names the poll id
// (seen as params.pollId, the shape of the board topic of a poll, GroupTopicPollParams); the detail
// is read for it. Only what Chat shows leaves the process: the question, the answers, the counts,
// who voted for what (ids, when the poll is not anonymous) and whether the owner voted.
import { ThreadType } from "zca-js";

/** The type of a poll message. */
export const POLL_MESSAGE_TYPE = "group.poll";

/** Most answers Chat takes; a Zalo poll with more is cut (Chat's own limit is 10). */
export const MAX_POLL_OPTIONS = 10;

/** Most polls read by one poll_read command. */
export const MAX_POLLS_PER_READ = 20;

/** Most voters named per answer. */
const MAX_VOTERS = 500;

/** Most mentions kept of one message. */
const MAX_MENTIONS = 50;

/** A poll id: decimal digits that fit a JavaScript number exactly. */
export function isPollId(value) {
	return typeof value === "string" && /^[0-9]{1,15}$/.test(value) && Number(value) > 0;
}

/** A Zalo id as a string, or "" when `value` is not one. */
function idOf(value) {
	const text = typeof value === "number" || typeof value === "string" ? String(value) : "";
	return /^[0-9]{1,20}$/.test(text) ? text : "";
}

/** `value` read as JSON when it is a string of JSON, else as it is. */
function parsed(value) {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
}

/**
 * The poll id a poll message's content names, "" when it names none: params.pollId (a string of
 * JSON or an object), or pollId / poll_id on the content itself.
 */
export function pollIdOf(content) {
	const c = parsed(content);
	if (c === null || typeof c !== "object") return "";
	const params = parsed(c.params);
	for (const candidate of [params?.pollId, params?.poll_id, c.pollId, c.poll_id]) {
		const id = typeof candidate === "number" || typeof candidate === "string" ? String(candidate) : "";
		if (isPollId(id)) return id;
	}
	return "";
}

/** The text of an answer or question: a string, cut to `max` characters. */
function textOf(value, max) {
	return typeof value === "string" ? value.slice(0, max) : "";
}

/**
 * What Chat gets of a poll detail: its id, question and answers in the order they were made
 * (Zalo's option ids grow with each answer), each with its votes, the voters' ids and whether the
 * owner chose it; whether several answers may be chosen, whether it is anonymous, whether it is
 * closed (locked, or past its end time at `nowMs`), who made it, and how many people voted.
 * null when the detail is not a poll.
 */
export function pollView(detail, nowMs = Date.now()) {
	if (detail === null || typeof detail !== "object") return null;
	const id = idOf(detail.poll_id);
	if (id === "" || !Array.isArray(detail.options)) return null;
	const options = detail.options
		.filter((o) => o !== null && typeof o === "object" && idOf(o.option_id) !== "")
		.sort((a, b) => Number(a.option_id) - Number(b.option_id))
		.slice(0, MAX_POLL_OPTIONS)
		.map((o) => ({
			id: idOf(o.option_id),
			text: textOf(o.content, 300),
			votes: Number.isInteger(o.votes) && o.votes >= 0 ? o.votes : 0,
			voted: o.voted === true,
			voters: Array.isArray(o.voters) ? o.voters.map(idOf).filter((v) => v !== "").slice(0, MAX_VOTERS) : [],
		}));
	const expires = Number(detail.expired_time);
	const voters = new Set(options.flatMap((o) => o.voters));
	const numVote = Number.isInteger(detail.num_vote) && detail.num_vote >= 0 ? detail.num_vote : 0;
	return {
		id,
		question: textOf(detail.question, 300),
		options,
		multiple: detail.allow_multi_choices === true,
		anonymous: detail.is_anonymous === true,
		closed: detail.closed === true || (Number.isFinite(expires) && expires > 0 && expires <= nowMs),
		creator: idOf(detail.creator),
		// num_vote counts the people who voted; the voters named (when the poll is not anonymous)
		// tell it too, and the larger is taken.
		voters: Math.max(numVote, voters.size),
	};
}

/** Reads the poll `pollId`; null when Zalo did not answer with a poll. */
export async function readPoll(api, pollId) {
	return pollView(await api.getPollDetail(Number(pollId)));
}

/** Thrown when a poll action is refused before any request: the poll is closed or an answer is unknown. */
export class PollRefusedError extends Error {
	constructor(reason) {
		super(reason);
		this.name = "PollRefusedError";
	}
}

/**
 * Makes the owner's answers to the poll `pollId` the answers at `indexes` (in pollView's order), or
 * takes the vote back when `indexes` is empty; answers with the poll after the vote.
 */
export async function votePoll(api, pollId, indexes) {
	const before = await readPoll(api, pollId);
	if (before === null) throw new PollRefusedError("not a poll");
	if (before.closed) throw new PollRefusedError("closed");
	if (indexes.length > 1 && !before.multiple) throw new PollRefusedError("one answer only");
	const ids = indexes.map((i) => {
		const option = before.options[i];
		if (option === undefined) throw new PollRefusedError("no such answer");
		return Number(option.id);
	});
	await api.votePoll(Number(pollId), ids);
	return (await readPoll(api, pollId)) ?? before;
}

/** Closes the poll `pollId`; answers with the poll after it. */
export async function lockPoll(api, pollId) {
	await api.lockPoll(Number(pollId));
	return readPoll(api, pollId);
}

/** Whether `command` describes a poll Chat can create: a question and 2 to 10 answers. */
export function isNewPoll(command) {
	const { question, options } = command;
	return (
		typeof question === "string" &&
		question.trim() !== "" &&
		question.length <= 300 &&
		Array.isArray(options) &&
		options.length >= 2 &&
		options.length <= MAX_POLL_OPTIONS &&
		options.every((o) => typeof o === "string" && o.trim() !== "" && o.length <= 300)
	);
}

/** Zalo took a createPoll request but its answer names no poll: the poll may exist (code "unclear"). */
class NoPollInAnswerError extends Error {
	constructor() {
		super("no poll in the answer");
		this.name = "NoPollInAnswerError";
	}
}

/** Creates a poll in the group `groupId`; answers with it. */
export async function createPoll(api, groupId, command) {
	const detail = await api.createPoll(
		{ question: command.question, options: command.options, allowMultiChoices: command.multiple === true, isAnonymous: command.anonymous === true },
		groupId,
	);
	const view = pollView(detail);
	if (view === null) throw new NoPollInAnswerError();
	return view;
}

/**
 * The mentions of a group message as Chat reads them: the mentioned person's id ("-1" for
 * everyone), and where the name is in the text, in UTF-16 code units as JavaScript counts them.
 */
export function mentionsOf(raw) {
	if (!Array.isArray(raw)) return [];
	const out = [];
	for (const m of raw) {
		if (m === null || typeof m !== "object") continue;
		const uid = m.uid === "-1" || m.uid === -1 ? "-1" : idOf(m.uid);
		if (uid === "" || !Number.isInteger(m.pos) || !Number.isInteger(m.len) || m.pos < 0 || m.len <= 0) continue;
		out.push({ uid, pos: m.pos, len: m.len });
		if (out.length === MAX_MENTIONS) break;
	}
	return out;
}

/**
 * The mentions of a send command, for a text to a group: each within `text` and pointing at a
 * person, or at everyone ("-1", Chat's "@all"). null when one is malformed, so the command is
 * refused whole.
 */
export function outgoingMentions(raw, text, type) {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw) || raw.length > MAX_MENTIONS) return null;
	if (type !== ThreadType.Group) return [];
	const out = [];
	for (const m of raw) {
		if (m === null || typeof m !== "object") return null;
		const uid = m.uid === "-1" ? "-1" : idOf(m.uid);
		if (uid === "" || !Number.isInteger(m.pos) || !Number.isInteger(m.len) || m.pos < 0 || m.len <= 0 || m.pos + m.len > text.length) {
			return null;
		}
		out.push({ uid, pos: m.pos, len: m.len });
	}
	return out;
}
