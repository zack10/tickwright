import { describe, expect, it } from "vitest";
import { rowStatus } from "../runs/model";
import { ALLOWANCE, ALLOWANCE_KIND, allowed, attention, fullness, movedAway, Project, resetDay, sharedBy, tokensLeft } from "./allowance";
import { sliderOf } from "../setup/repositories";

describe("a project's monthly allowance", () => {
  it("warns from 80% and is used up only at all of it, never shown full early", () => {
    expect(fullness(39_999_999, 50_000_000)).toEqual({ percent: 79, bar: 79, state: "normal" });
    expect(fullness(40_000_000, 50_000_000).state).toBe("near");
    expect(fullness(49_999_999, 50_000_000)).toEqual({ percent: 99, bar: 99, state: "near" });
    expect(fullness(51_000_000, 50_000_000)).toEqual({ percent: 102, bar: 100, state: "full" });
  });

  it("names the day in UTC, where the month is counted", () => {
    expect(resetDay("2027-02-01T00:00:00.000Z")).toBe("February 1");
  });

  it("says what a project's next run can use, never less than nothing", () => {
    const of = (monthlyTokens: number | null, tokens: number) => tokensLeft({ monthlyTokens, month: { tokens } } as Project, 5_000_000);
    expect(of(50_000_000, 21_300_000)).toBe("28.7M of 50M left this month");
    expect(of(50_000_000, 51_000_000)).toBe("0 of 50M left this month");
    expect(of(null, 51_000_000)).toBe("each run up to 5M");
  });

  it("still counts the tokens of a repository that has moved away", () => {
    expect(movedAway({ month: { tokens: 10 }, repositories: [{ tokens: 4 }, { tokens: 1 }] } as Project)).toBe(5);
  });

  it("names up to two repositories and counts more", () => {
    expect(sharedBy([{ name: "a/one" }, { name: "b/two" }])).toBe("one, two");
    expect(sharedBy([{ name: "a/one" }, { name: "b/two" }, { name: "b/three" }])).toBe("3 repositories");
  });

  const project = (name: string, used: number, max: number | null) => ({ name, repositories: [{ name: `me/${name}`, tokens: 0, runs: 0 }], monthlyTokens: max, month: { tokens: used } }) as Project;

  it("lists the fullest project first, leaves out those without one, and follows the chosen repository", () => {
    const projects = [project("low", 30, 100), project("none", 900, null), project("high", 9, 10)];
    expect(allowed(projects).map(({ name }) => name)).toEqual(["high", "low"]);
    expect(allowed(projects, "me/low").map(({ name }) => name)).toEqual(["low"]);
    expect(allowed(projects, "me/none")).toEqual([]);
  });

  it("names the project that needs attention among several, and counts the others", () => {
    const calm = project("calm", 1, 10), near = project("near", 85, 100), full = project("full", 11, 10);
    expect(attention([calm], "February 1")).toBeNull();
    expect(attention([near, calm], "February 1")).toMatchObject({ state: "near", title: "near has used 85% of its tokens", body: "Nothing stops yet. When they are used up, its new runs wait." });
    expect(attention([full, near, calm], "February 1")).toMatchObject({ state: "full", title: "full has used up its tokens", body: "Its new runs wait until February 1, or until you raise the allowance. 1 more project is above 80%." });
    expect(attention([full, full], "February 1")?.title).toBe("2 projects have used up their tokens");
  });

  it("is set with a slider from 1 to 1,000 million that marks 50", () => {
    const { stops, marks } = sliderOf(ALLOWANCE_KIND, { ...ALLOWANCE, own: null });
    expect([stops[0], stops.at(-1)]).toEqual([1_000_000, 1_000_000_000]);
    expect(marks.map((mark) => mark.value)).toContain(50_000_000);
  });

  it("says a run waits for it, unless the run has ended since", () => {
    expect(rowStatus({ status: "QUEUED", waitsForAllowance: true })).toMatchObject({ label: "Waits for the allowance", tone: "warn", group: "running" });
    expect(rowStatus({ status: "CANCELED", waitsForAllowance: true }).label).toBe("Canceled");
    expect(rowStatus({ status: "QUEUED", waitsForAllowance: false }).label).toBe("Queued");
  });
});
