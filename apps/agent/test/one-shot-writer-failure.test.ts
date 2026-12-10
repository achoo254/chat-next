import { describe, expect, it } from "vitest";
import { failureReason } from "../src/providers/claude/one-shot-writer.ts";

describe("failureReason", () => {
  const warning = "Warning: this sign-in ends between two dates. Run claude auth login before then.";

  it("names the real error, not a warning printed after it", () => {
    expect(failureReason(`API Error: 529 overloaded\n${warning}\n`, 1)).toBe("API Error: 529 overloaded");
  });

  it("falls back to the exit code when stderr holds only warnings", () => {
    expect(failureReason(`${warning}\n`, 1)).toBe("claude exited with 1");
    expect(failureReason("", null)).toBe("claude exited with a signal");
  });

  it("says no answer came when claude ended well but wrote nothing", () => {
    expect(failureReason(warning, 0)).toBe("claude gave no answer");
  });

  it("keeps the last line of a plain error", () => {
    expect(failureReason("first\nInvalid API key · Please run /login\n", 1)).toBe("Invalid API key · Please run /login");
  });
});
