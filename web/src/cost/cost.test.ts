// All data here is made up: the repository is public, and real runs hold other projects' tickets and code.
import { describe, expect, it } from "vitest";
import { refusal } from "../../relay";
import { activeSection, attemptSplit, chartDays, chartScale, compact, CostDay, CostRun, dollars, legendOf, outcomeChip, outcomeCounts, OUTCOMES, PAGE_SIZES, paginate, percent, segmentsOf, sortRuns, summaryPath, tipSide, tokenText, tooltipOf, unpricedModels } from "./cost";

const now = Date.UTC(2026, 11, 11, 15, 0, 0);
const day = (date: string, plan: number, change: number, other = 0, byModel: CostDay["byModel"] = []): CostDay => ({ day: date, tokens: plan + change + other, calls: 0, byGroup: { plan, change, other }, byModel });
const run = (over: Partial<CostRun>): CostRun => ({ planVersions: [], attempts: [], id: "r", title: "A ticket", repository: "o/r", createdAt: "2026-12-01T00:00:00Z", outcome: "no_merged_change", models: ["m"], calls: 1, tokens: 10, planTokens: 1, changeTokens: 2, roundTokens: 3, cost: null, ...over });

describe("the Cost tab's read", () => {
  it("asks for the last days, today included, from midnight UTC, and adds a filter only when one is set", () => {
    expect(summaryPath({ days: 30 }, now)).toBe("/api/llm/usage/summary?from=2026-11-12T00:00:00.000Z");
    expect(summaryPath({ days: 7, repositoryId: "00000000-0000-4000-8000-000000000000", model: "gpt-5.6-luna", outcome: "merged_as_written" }, now)).toBe(
      "/api/llm/usage/summary?from=2026-12-05T00:00:00.000Z&repositoryId=00000000-0000-4000-8000-000000000000&model=gpt-5.6-luna&outcome=merged_as_written",
    );
  });
  it("is the same path all day, so the page does not read again on every render (the first build did, once a second)", () => {
    const filters = { days: 30 };
    expect(summaryPath(filters, Date.UTC(2026, 11, 11, 0, 0, 0))).toBe(summaryPath(filters, Date.UTC(2026, 11, 11, 23, 59, 59)));
    expect(summaryPath(filters, Date.UTC(2026, 11, 11, 23, 59, 59))).not.toBe(summaryPath(filters, Date.UTC(2026, 11, 12, 0, 0, 0)));
  });
  it("is always a read the relay passes, for every period and filter the page offers", () => {
    for (const path of [summaryPath({ days: 365 }, now), summaryPath({ days: 90, repositoryId: "00000000-0000-4000-8000-000000000000", model: "deepseek-flash", outcome: "pr_open" }, now)])
      expect(refusal("GET", path, "localhost:5180")).toBeNull();
    for (const [outcome] of OUTCOMES) expect(refusal("GET", summaryPath({ days: 30, outcome }, now), "localhost:5180")).toBeNull();
  });
});

describe("numbers as the page writes them", () => {
  it("groups thousands and shortens the chart's axis", () => {
    expect(tokenText(1203880)).toBe("1,203,880");
    expect([compact(950), compact(120_400), compact(3_623_850), compact(150_000_000)]).toEqual(["950", "120k", "3.6M", "150M"]);
  });
  it("says a share in whole percent, a dash for nothing to divide, and never a 0 for something small", () => {
    expect([percent(0.62), percent(0.995), percent(0), percent(0.004), percent(null)]).toEqual(["62%", "100%", "0%", "<1%", "–"]);
  });
  it("shows dollars to the cent, a dash with no price, and not $0.00 for a real cost", () => {
    expect([dollars(1.846), dollars(0), dollars(0.004), dollars(null)]).toEqual(["$1.85", "$0.00", "<$0.01", "–"]);
  });
  it("names how a run ended", () => {
    expect(outcomeChip("merged_as_written")).toEqual({ label: "Merged as written", tone: "ok" });
    expect(outcomeChip("merged_changed").tone).toBe("warn");
    expect(OUTCOMES.map(([key]) => key)).toEqual(["merged_as_written", "merged_changed", "pr_open", "in_progress", "no_merged_change"]);
  });
});

describe("the chart of days", () => {
  it("covers the last days ending today in order, a quiet day as zero", () => {
    const days = chartDays([day("2026-12-11", 10, 90), day("2026-12-09", 0, 50)], 4, now);
    expect(days.map((d) => [d.label, d.tokens])).toEqual([["Dec 8", 0], ["Dec 9", 50], ["Dec 10", 0], ["Dec 11", 100]]);
  });
  it("splits a day by what the tokens were for, leaving out parts with none", () => {
    const [d] = chartDays([day("2026-12-11", 10, 90)], 1, now);
    expect(segmentsOf(d, "purpose", []).map((s) => [s.label, s.tokens, s.colour])).toEqual([["Plan", 10, 0], ["Change", 90, 1]]);
  });
  it("splits a day by model: the biggest three apart, the rest together, each model its own colour", () => {
    const byModel = [
      { model: "openai/luna", tokens: 60 },
      { model: "openai/sol", tokens: 20 },
      { model: "deepseek/flash", tokens: 10 },
      { model: "ollama/small", tokens: 5 },
      { model: "ollama/tiny", tokens: 5 },
    ];
    const [d] = chartDays([day("2026-12-11", 0, 100, 0, byModel)], 1, now);
    const order = ["openai/luna", "openai/sol", "deepseek/flash", "ollama/small", "ollama/tiny"];
    expect(segmentsOf(d, "model", order).map((s) => [s.label, s.tokens, s.colour])).toEqual([["luna", 60, 0], ["sol", 20, 1], ["flash", 10, 2], ["Other models", 10, 3]]);
  });
  it("lists in the legend only the parts present, in colour order", () => {
    const days = chartDays([day("2026-12-11", 0, 100), day("2026-12-10", 5, 0, 7)], 2, now);
    expect(legendOf(days, "purpose", []).map((s) => s.label)).toEqual(["Plan", "Change", "Other"]);
    expect(legendOf(chartDays([day("2026-12-11", 0, 100)], 1, now), "purpose", []).map((s) => s.label)).toEqual(["Change"]);
  });
  it("writes a bar's tooltip: the weekday and date, the day's total and calls, and each part with its share of the day", () => {
    const [d] = chartDays([{ ...day("2026-12-11", 25, 75), calls: 40 }], 1, now);
    const tip = tooltipOf(d, "purpose", []);
    expect(tip.title).toBe("Friday, Dec 11");
    expect([tip.total, tip.calls]).toEqual([100, 40]);
    expect(tip.rows.map((r) => [r.label, r.tokens, r.share, r.colour])).toEqual([["Plan", 25, 0.25, 0], ["Change", 75, 0.75, 1]]);
  });
  it("says nothing about parts on a quiet day, and does not divide by its zero tokens into a share", () => {
    const [d] = chartDays([], 1, now);
    expect(tooltipOf(d, "purpose", [])).toMatchObject({ total: 0, calls: 0, rows: [] });
  });
  it("opens a tooltip to the right of a bar in the left half of the chart and to the left in the right half, so it stays inside", () => {
    expect(Array.from({ length: 6 }, (_, i) => tipSide(i, 6))).toEqual(["start", "start", "start", "end", "end", "end"]);
  });
  it("draws the daily limit only once a day passes half of it, and then scales the chart to it", () => {
    expect(chartScale([{ tokens: 3_600_000 }], 150_000_000)).toEqual({ max: 3_600_000, limitDrawn: false });
    expect(chartScale([{ tokens: 80_000_000 }], 150_000_000)).toEqual({ max: 150_000_000, limitDrawn: true });
    expect(chartScale([], 150_000_000)).toEqual({ max: 1, limitDrawn: false });
    expect(chartScale([{ tokens: 5 }], 0)).toEqual({ max: 5, limitDrawn: false });
  });
});

describe("the run list", () => {
  const runs = [run({ id: "a", title: "Beta", tokens: 20, createdAt: "2026-12-02T00:00:00Z" }), run({ id: "b", title: "Alpha", tokens: 30, createdAt: "2026-12-03T00:00:00Z" }), run({ id: "c", title: "Gamma", tokens: 10, createdAt: "2026-12-01T00:00:00Z" })];
  it("sorts by a number either way, by date, and by title", () => {
    expect(sortRuns(runs, "tokens", true).map((r) => r.id)).toEqual(["b", "a", "c"]);
    expect(sortRuns(runs, "tokens", false).map((r) => r.id)).toEqual(["c", "a", "b"]);
    expect(sortRuns(runs, "createdAt", true).map((r) => r.id)).toEqual(["b", "a", "c"]);
    expect(sortRuns(runs, "title", false).map((r) => r.title)).toEqual(["Alpha", "Beta", "Gamma"]);
  });
  it("does not reorder the list it was given", () => {
    const before = runs.map((r) => r.id);
    sortRuns(runs, "tokens", true);
    expect(runs.map((r) => r.id)).toEqual(before);
  });
  it("pages the list: rows of a page, where it starts and ends, and how many pages there are", () => {
    const items = Array.from({ length: 25 }, (_, i) => i + 1);
    expect(paginate(items, 1, 10)).toMatchObject({ rows: items.slice(0, 10), page: 1, pages: 3, from: 1, to: 10, total: 25 });
    expect(paginate(items, 3, 10)).toMatchObject({ rows: [21, 22, 23, 24, 25], page: 3, pages: 3, from: 21, to: 25, total: 25 });
    expect(paginate(items, 1, 100)).toMatchObject({ pages: 1, from: 1, to: 25 });
    expect(PAGE_SIZES).toEqual([10, 20, 50, 100]);
  });
  it("falls back to the last page when the list got shorter, and says 0 of 0 for an empty one", () => {
    expect(paginate([1, 2, 3], 9, 2)).toMatchObject({ rows: [3], page: 2, pages: 2 });
    expect(paginate([1, 2, 3], 0, 2).page).toBe(1);
    expect(paginate([], 1, 10)).toEqual({ rows: [], page: 1, pages: 1, from: 0, to: 0, total: 0 });
  });
  it("counts how runs ended over every repository, not only the listed ones", () => {
    expect(outcomeCounts({ perRepository: [{ mergedAsWritten: 2, mergedChanged: 1, noMergedChange: 5 }, { mergedAsWritten: 1, mergedChanged: 0, noMergedChange: 3 }] })).toEqual({ asWritten: 3, changed: 1, none: 8 });
  });
});

describe("the Prices screen", () => {
  it("lists the models that used tokens and have no price, the biggest first", () => {
    const price = { inputPer1M: 1, outputPer1M: 2 };
    const perModel = [
      { provider: "p", model: "small", tokens: 5, price: null },
      { provider: "p", model: "priced", tokens: 99, price },
      { provider: "p", model: "big", tokens: 50, price: null },
    ];
    expect(unpricedModels(perModel).map((m) => m.model)).toEqual(["big", "small"]);
  });
  it("is read through the relay, and writes to prices are not", () => {
    expect(refusal("GET", "/api/llm/prices", "localhost:5180")).toBeNull();
    for (const method of ["POST", "DELETE"]) expect(refusal(method, "/api/llm/prices", "localhost:5180", "http://localhost:5180", "application/json")?.status).toBe(405);
  });
});

describe("the Cost tab's breakdowns", () => {
  it("splits a run's tokens into the first attempt and all the later ones", () => {
    const attempt = (number: number, tokens: number) => ({ number, tokens, rejected: false, issues: [] });
    expect(attemptSplit([attempt(1, 500), attempt(2, 200), attempt(3, 100)])).toEqual({ first: 500, later: 300 });
    expect(attemptSplit([attempt(1, 500)])).toEqual({ first: 500, later: 0 });
    expect(attemptSplit([])).toEqual({ first: 0, later: 0 });
  });
});

describe("the Cost tab's section bar", () => {
  it("marks the last section whose top has passed the line, and the first before any has", () => {
    expect(activeSection([200, 500, 900], 80)).toBe(0);
    expect(activeSection([-600, 40, 400], 80)).toBe(1);
    expect(activeSection([-900, -500, 60], 80)).toBe(2);
  });
});
