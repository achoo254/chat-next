import { describe, expect, test } from "vitest";
import { isoWeek } from "../../src/kb/iso-week.ts";

describe("isoWeek", () => {
	test("ISO weeks in Vietnam time", () => {
		// Monday 7 December 2026, 10:00 in Vietnam.
		expect(isoWeek(Date.UTC(2026, 11, 7, 3))).toBe("2026-W50");
		// Sunday 23:00 UTC is Monday 06:00 in Vietnam.
		expect(isoWeek(Date.UTC(2026, 11, 6, 23))).toBe("2026-W50");
		// Sunday 16:59 UTC is still Sunday in Vietnam: the week before.
		expect(isoWeek(Date.UTC(2026, 11, 6, 16, 59))).toBe("2026-W49");
		// 1 January 2027 is a Friday: its week belongs to 2026.
		expect(isoWeek(Date.UTC(2027, 0, 1, 3))).toBe("2026-W53");
	});
});
