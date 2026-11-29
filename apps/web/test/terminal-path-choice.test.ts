// Which path the terminal keeps: the direct one unless it is clearly slower than the relay.
import { describe, expect, it } from "vitest";
import { addSample, directSlower, judged, MIN_PATH_SAMPLES, PATH_SAMPLES, SLOWER_MARGIN_MS } from "../src/terminal/terminal-path-choice.ts";

const times = (n: number, ms: number) => Array.from({ length: n }, () => ms);

describe("directSlower", () => {
	it("needs enough samples of both paths", () => {
		expect(directSlower(times(MIN_PATH_SAMPLES - 1, 200), times(MIN_PATH_SAMPLES, 10))).toBe(false);
		expect(directSlower(times(MIN_PATH_SAMPLES, 200), times(MIN_PATH_SAMPLES - 1, 10))).toBe(false);
		expect(directSlower(times(MIN_PATH_SAMPLES, 200), times(MIN_PATH_SAMPLES, 10))).toBe(true);
		expect(judged(times(MIN_PATH_SAMPLES, 1), times(MIN_PATH_SAMPLES - 1, 1))).toBe(false);
		expect(judged(times(MIN_PATH_SAMPLES, 1), times(MIN_PATH_SAMPLES, 1))).toBe(true);
	});

	it("leaves the direct path only past the margin", () => {
		expect(directSlower(times(3, 60 + SLOWER_MARGIN_MS), times(3, 60))).toBe(false);
		expect(directSlower(times(3, 61 + SLOWER_MARGIN_MS), times(3, 60))).toBe(true);
		// Across two networks: direct about 112 ms against the relay about 60 ms.
		expect(directSlower([110, 112, 115], [58, 60, 63])).toBe(true);
		// The same machine: direct takes next to nothing.
		expect(directSlower([1, 1, 2], [58, 60, 63])).toBe(false);
	});

	it("judges on the shortest round trips, so time spent in a queue does not decide", () => {
		expect(directSlower([10, 400, 300], [60, 61, 59])).toBe(false);
		expect(directSlower([110, 112, 114], [60, 900, 950])).toBe(true);
	});
});

describe("addSample", () => {
	it("keeps the newest samples and ignores bad values", () => {
		const s: number[] = [];
		for (let i = 0; i < PATH_SAMPLES + 2; i++) addSample(s, i);
		addSample(s, Number.NaN);
		addSample(s, -1);
		expect(s).toEqual([2, 3, 4, 5, 6]);
	});
});
