import { describe, expect, it } from "vitest";
import { rowStatus } from "../runs/model";
import { ALLOWANCE, ALLOWANCE_KIND, fullness, resetDay, sharedBy } from "./allowance";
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

  it("names up to two repositories and counts more", () => {
    expect(sharedBy([{ name: "a/one" }, { name: "b/two" }])).toBe("one, two");
    expect(sharedBy([{ name: "a/one" }, { name: "b/two" }, { name: "b/three" }])).toBe("3 repositories");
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
