import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudIdOf } from "../src/cloud.mjs";

const apiWith = (loginInfo) => ({ getContext: () => ({ loginInfo }) });

test("the storage conversation is the one Zalo names at login", () => {
	assert.equal(cloudIdOf(apiWith({ send2me_id: "1098" })), "1098");
	assert.equal(cloudIdOf(apiWith({ send2me_id: 1098 })), "1098");
});

test("an account without a usable id has none", () => {
	for (const info of [undefined, {}, { send2me_id: "" }, { send2me_id: "0" }, { send2me_id: "12a" }, { send2me_id: "1".repeat(21) }, { send2me_id: {} }])
		assert.equal(cloudIdOf(apiWith(info)), "");
});
