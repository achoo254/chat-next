import assert from "node:assert/strict";
import test from "node:test";
import { ThreadType } from "zca-js";
import { isAllowed } from "../src/egress-guard.mjs";
import { pageFor } from "../src/history.mjs";
import {
	createPoll,
	isNewPoll,
	isPollId,
	lockPoll,
	mentionsOf,
	outgoingMentions,
	PollRefusedError,
	pollIdOf,
	pollView,
	readPoll,
	votePoll,
} from "../src/poll.mjs";
import { sendFailure, sendText } from "../src/send.mjs";
import { offlineApi, zaloAnswer } from "./offline-api.mjs";

/** A poll detail as Zalo answers getPollDetail (zca-js PollDetail), answers out of order. */
const DETAIL = {
	creator: "111",
	question: "Ăn gì?",
	options: [
		{ content: "Bún", votes: 1, voted: true, voters: ["999"], option_id: 502 },
		{ content: "Phở", votes: 2, voted: false, voters: ["111", "222"], option_id: 501 },
	],
	joined: true,
	closed: false,
	poll_id: 4242,
	allow_multi_choices: false,
	allow_add_new_option: false,
	is_anonymous: false,
	poll_type: 0,
	created_time: 1,
	updated_time: 2,
	expired_time: 0,
	is_hide_vote_preview: false,
	num_vote: 3,
};

/** An API that records each request (and its decoded params) and answers them in turn. */
function recording(...answers) {
	const requests = [];
	const api = offlineApi(async (url, options) => {
		requests.push({ url: new URL(url), method: options?.method ?? "GET" });
		return zaloAnswer(answers[Math.min(requests.length - 1, answers.length - 1)]);
	});
	return { api, requests };
}

test("the poll id is read from the content of a poll message, whatever shape names it", () => {
	assert.equal(pollIdOf({ title: "Ăn gì?", params: JSON.stringify({ pollId: 4242, title: "Ăn gì?" }) }), "4242");
	assert.equal(pollIdOf({ params: { pollId: "77" } }), "77");
	assert.equal(pollIdOf({ pollId: 5 }), "5");
	assert.equal(pollIdOf(JSON.stringify({ poll_id: 6 })), "6");
	assert.equal(pollIdOf({ params: "not json" }), "");
	assert.equal(pollIdOf("Ăn gì?"), "");
	assert.equal(pollIdOf({ pollId: 0 }), "");
	assert.equal(isPollId("4242"), true);
	assert.equal(isPollId("1".repeat(16)), false);
});

test("a poll's answers come in the order they were made, with votes, voters and the owner's choice", () => {
	const view = pollView(DETAIL, 10);
	assert.deepEqual(view, {
		id: "4242",
		question: "Ăn gì?",
		options: [
			{ id: "501", text: "Phở", votes: 2, voted: false, voters: ["111", "222"] },
			{ id: "502", text: "Bún", votes: 1, voted: true, voters: ["999"] },
		],
		multiple: false,
		anonymous: false,
		closed: false,
		creator: "111",
		voters: 3,
	});
	assert.equal(pollView({ ...DETAIL, expired_time: 5 }, 10).closed, true);
	assert.equal(pollView({ ...DETAIL, closed: true }, 10).closed, true);
	assert.equal(pollView({ question: "x" }), null);
	assert.equal(pollView(null), null);
});

test("reading a poll is one request to the group service's poll detail, a host the guard allows", async () => {
	const { api, requests } = recording({ error_code: 0, data: DETAIL });
	const view = await readPoll(api, "4242");
	assert.equal(view.id, "4242");
	assert.equal(requests.length, 1);
	assert.equal(requests[0].url.host, "group-svc.chat.zalo.me");
	assert.equal(requests[0].url.pathname, "/api/poll/detail");
	assert.equal(isAllowed({ host: requests[0].url.host }), true);
});

test("a vote maps Chat's answer indexes to Zalo's option ids, then reads the poll again", async () => {
	const after = { ...DETAIL, options: DETAIL.options.map((o) => ({ ...o, voted: o.option_id === 501 })) };
	const { api, requests } = recording({ error_code: 0, data: DETAIL }, { error_code: 0, data: { options: [] } }, { error_code: 0, data: after });
	const view = await votePoll(api, "4242", [0]);
	assert.deepEqual(
		requests.map((r) => r.url.pathname),
		["/api/poll/detail", "/api/poll/vote", "/api/poll/detail"],
	);
	assert.equal(view.options[0].voted, true);
});

test("a vote in a closed poll, on an unknown answer or for two answers of a one-answer poll is refused before any vote", async () => {
	for (const [detail, indexes] of [
		[{ ...DETAIL, closed: true }, [0]],
		[DETAIL, [5]],
		[DETAIL, [0, 1]],
	]) {
		const { api, requests } = recording({ error_code: 0, data: detail });
		await assert.rejects(votePoll(api, "4242", indexes), PollRefusedError);
		assert.deepEqual(
			requests.map((r) => r.url.pathname),
			["/api/poll/detail"],
		);
	}
});

test("closing a poll goes to poll/end; creating one to poll/create and answers with the new poll", async () => {
	const lock = recording({ error_code: 0, data: "" }, { error_code: 0, data: { ...DETAIL, closed: true } });
	assert.equal((await lockPoll(lock.api, "4242")).closed, true);
	assert.equal(lock.requests[0].url.pathname, "/api/poll/end");

	const create = recording({ error_code: 0, data: DETAIL });
	const view = await createPoll(create.api, "9001", { question: "Ăn gì?", options: ["Phở", "Bún"], multiple: false, anonymous: true });
	assert.equal(view.id, "4242");
	assert.equal(create.requests.length, 1);
	assert.equal(create.requests[0].url.pathname, "/api/poll/create");
	assert.equal(isNewPoll({ question: "q", options: ["a", "b"] }), true);
	assert.equal(isNewPoll({ question: "q", options: ["a"] }), false);
	assert.equal(isNewPoll({ question: " ", options: ["a", "b"] }), false);
});

test("the mentions of a group message keep the person, the place and everyone; anything malformed is dropped", () => {
	assert.deepEqual(
		mentionsOf([
			{ uid: "222", pos: 0, len: 4, type: 0 },
			{ uid: "-1", pos: 5, len: 4, type: 1 },
			{ uid: "abc", pos: 0, len: 1 },
			{ uid: "333", pos: -1, len: 1 },
			{ uid: "333", pos: 1, len: 0 },
			null,
		]),
		[
			{ uid: "222", pos: 0, len: 4 },
			{ uid: "-1", pos: 5, len: 4 },
		],
	);
	assert.deepEqual(mentionsOf(undefined), []);
});

test("mentions of a send go to a group only, within the text, a person or everyone", () => {
	assert.deepEqual(outgoingMentions([{ uid: "222", pos: 0, len: 4 }], "@Hoa ơi", ThreadType.Group), [{ uid: "222", pos: 0, len: 4 }]);
	assert.deepEqual(outgoingMentions([{ uid: "222", pos: 0, len: 4 }], "@Hoa ơi", ThreadType.User), []);
	assert.deepEqual(outgoingMentions(undefined, "x", ThreadType.Group), []);
	assert.deepEqual(outgoingMentions([{ uid: "-1", pos: 0, len: 4 }], "@all ơi", ThreadType.Group), [{ uid: "-1", pos: 0, len: 4 }]);
	assert.equal(outgoingMentions([{ uid: "222", pos: 5, len: 4 }], "@Hoa ơi", ThreadType.Group), null);
	assert.deepEqual(outgoingMentions([{ uid: "-1", pos: 0, len: 4 }], "@all ơi", ThreadType.User), []);
	assert.equal(outgoingMentions([{ uid: "-2", pos: 0, len: 4 }], "@all ơi", ThreadType.Group), null);
	assert.equal(outgoingMentions("x", "@Hoa ơi", ThreadType.Group), null);
});

test("a text with mentions to a group goes out as one request to the group service's mention path", async () => {
	const { api, requests } = recording({ error_code: 0, data: { msgId: 88 } });
	const sent = await sendText(api, "9001", "@Hoa ơi", ThreadType.Group, [{ uid: "222", pos: 0, len: 4 }]);
	assert.equal(sent.msgId, "88");
	assert.equal(requests.length, 1);
	assert.equal(requests[0].url.host, "group-svc.chat.zalo.me");
	assert.equal(requests[0].url.pathname, "/api/group/mention");
});

test("a poll message of a history page names its poll", () => {
	const page = pageFor(
		[
			{ threadId: "9001", isSelf: true, data: { msgType: "group.poll", content: { params: '{"pollId":4242}' }, msgId: "1", cliMsgId: "2", ts: "10" } },
			{ threadId: "9001", isSelf: false, data: { msgType: "webchat", content: "hi", msgId: "3", cliMsgId: "4", ts: "11" } },
		],
		"9001",
	);
	assert.equal(page.messages[0].pollId, "4242");
	assert.equal("pollId" in page.messages[1], false);
});

test("an answer to createPoll that names no poll is not a refusal: the poll may exist", async () => {
	const { api } = recording({ error_code: 0, data: {} });
	await assert.rejects(createPoll(api, "9001", { question: "q", options: ["a", "b"] }), (error) => {
		assert.equal(error instanceof PollRefusedError, false);
		assert.equal(sendFailure(error).code, "unclear");
		return true;
	});
});
