import { describe, expect, it } from "vitest";
import { LIMITS, readLimit, shownLimit, stateOf } from "./repositories";

const source = (error: string | null) => ({ name: "T", details: [], error, checkedAt: null });
const environment = { hash: "h", setup: [], checks: {}, env: {}, rationale: "", runId: "r" };

describe("a repository's state", () => {
  it("says what waits for a person before anything else", () => {
    expect(stateOf({ environment, sources: [source("refused")] }).text).toBe("Environment waits for you");
    expect(stateOf({ environment: null, sources: [source(null), source("refused")] }).text).toBe("Not connected");
    expect(stateOf({ environment: null, sources: [] }).text).toBe("No tickets");
    expect(stateOf({ environment: null, sources: [source(null)] }).text).toBe("Ready");
  });
});

describe("a repository's run limits", () => {
  const [time, steps, tokens] = LIMITS;
  const limit = (min: number, max: number, own: number | null = null) => ({ own, standard: min, min, max });

  it("shows time in minutes and tokens in millions with at most one decimal", () => {
    expect(shownLimit(time, 3600)).toBe("60");
    expect(shownLimit(tokens, 2_500_000)).toBe("2.5");
    expect(shownLimit(steps, 60_000)).toBe("60,000");
  });

  it("reads a field in the API's unit, and an empty one as the default", () => {
    expect(readLimit(time, limit(300, 14_400), " 90 ")).toEqual({ value: 5400 });
    expect(readLimit(tokens, limit(200_000, 50_000_000), "2.3")).toEqual({ value: 2_300_000 });
    expect(readLimit(steps, limit(1000, 200_000), "60,000")).toEqual({ value: 60_000 });
    expect(readLimit(time, limit(300, 14_400, 5400), "  ")).toEqual({});
  });

  it("marks what the API would refuse, and never reads a decimal comma as thousands", () => {
    for (const text of ["4", "241", "7.5", "-5", "abc", "1e2"]) expect(readLimit(time, limit(300, 14_400), text).error).toBe("Enter a whole number from 5 to 240.");
    for (const text of ["0.1", "50.1", "2,5", "2.55"]) expect(readLimit(tokens, limit(200_000, 50_000_000), text).error).toBe("Enter a number from 0.2 to 50, like 2.5.");
  });

  it("keeps a finer value set through the API when its field is left as it was", () => {
    expect(readLimit(time, limit(300, 14_400, 1000), shownLimit(time, 1000))).toEqual({ value: 1000 });
    expect(readLimit(tokens, limit(200_000, 50_000_000, 2_250_000), shownLimit(tokens, 2_250_000))).toEqual({ value: 2_250_000 });
  });
});
