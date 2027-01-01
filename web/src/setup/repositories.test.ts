import { describe, expect, it } from "vitest";
import { LIMITS, nearestStop, readLimit, sameNames, shownLimit, sliderOf, spokenLimit, stateOf } from "./repositories";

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

describe("who is listed on a repository", () => {
  it("is unchanged when the same names come back in another order", () => {
    expect(sameNames(["ana", "bo"], ["bo", "ana"])).toBe(true);
    expect(sameNames(["ana"], ["ana", "bo"])).toBe(false);
    expect(sameNames(["ana"], ["bo"])).toBe(false);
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

  it("reads the default's own value as the default, unless the repository has set it itself", () => {
    const hour = { standard: 3600, min: 300, max: 14_400 };
    expect(readLimit(time, { ...hour, own: 5400 }, "60")).toEqual({});
    expect(readLimit(time, { ...hour, own: 3600 }, "60")).toEqual({ value: 3600 });
  });

  it("says a time in hours and minutes", () => {
    expect([300, 3600, 5400, 14_400, 1000].map((value) => spokenLimit(time, value))).toEqual(["5 minutes", "1 hour", "1 hour 30 minutes", "4 hours", "16.7 minutes"]);
    expect(spokenLimit(time, 5400, true)).toBe("1 h 30 min");
    expect(spokenLimit(tokens, 10_000_000)).toBe("10 million");
  });

  it("gives every slider the API's whole range and the default, with every stop a value its number box accepts", () => {
    const ranges = { maxRunSeconds: [3600, 300, 14_400], maxAgentSteps: [150, 5, 200], maxRunTokens: [5_000_000, 200_000, 50_000_000], maxChangedFiles: [20, 1, 1000], maxInstructionChars: [20_000, 1000, 200_000] };
    for (const kind of LIMITS) {
      const [standard, min, max] = ranges[kind.name];
      const all = { own: null, standard, min, max };
      const { stops, marks } = sliderOf(kind, all);
      expect([stops[0], stops.at(-1)]).toEqual([min, max]);
      expect(stops).toContain(standard);
      for (const stop of stops) expect(readLimit(kind, all, shownLimit(kind, stop))).toEqual(stop === standard ? {} : { value: stop });
      expect(marks.map((mark) => mark.value)).toEqual(expect.arrayContaining([min, standard, max]));
    }
  });

  it("leaves out the marks that would cover the default's, and a default outside the range", () => {
    expect(sliderOf(steps, { own: null, standard: 190, min: 5, max: 200 }).marks.map((mark) => mark.value)).toEqual([5, 50, 100, 150, 190]);
    expect(sliderOf(steps, { own: null, standard: 900, min: 5, max: 200 }).stops.at(-1)).toBe(200);
  });

  it("puts the handle on the stop closest to a typed value", () => {
    expect(nearestStop([5, 30, 60], 37)).toBe(1);
    expect(nearestStop([5, 30, 60], 900)).toBe(2);
  });
});
