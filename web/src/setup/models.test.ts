import { describe, expect, it } from "vitest";
import type { Project } from "../shared/allowance";
import { changedModels, chosenOf, draftOf, groupsOf, idOf, providersOf, runCost, runDraft, stepCost } from "./models";

const providers = [{ key: "openai", label: "OpenAI" }, { key: "other", label: "Other" }];
const project: Project = {
  id: "p", name: "default", empty: false, repositories: [], provider: "openai", model: "small", keys: ["openai"], monthlyTokens: null,
  steps: { plan: null, code: null, review: { provider: "other", model: "org/big" } },
  month: { tokens: 0, cost: null, lastTokens: 0, costPerMillion: null },
};
const offers = {
  openai: { models: ["big", "small"], costs: { small: { plan: 0.02, code: 0.14, review: 0.02 }, big: { plan: 0.2, code: 1, review: null } } },
  other: { models: ["org/big"], costs: {} },
};

describe("the models of a project", () => {
  it("keeps a model whose name has a slash with its provider", () => {
    expect(chosenOf(idOf({ provider: "other", model: "org/big" }))).toEqual({ provider: "other", model: "org/big" });
    expect(draftOf(project)).toEqual({ main: "openai/small", plan: "", code: "", review: "other/org/big" });
    expect(draftOf({ ...project, provider: null, model: null }).main).toBe("");
  });

  it("reads the models of every provider with a key or in use", () => {
    expect(providersOf(project)).toEqual(["openai", "other"]);
  });

  it("lists what is chosen now even when its provider did not answer", () => {
    expect(groupsOf({ openai: offers.openai }, "other/org/big", providers)).toEqual([
      { provider: "openai", name: "OpenAI", count: 2, first: ["openai/big", "openai/small"], rest: [] },
      { provider: "other", name: "Other", count: 1, first: ["other/org/big"], rest: [] },
    ]);
  });

  it("opens with the models that have a known price, and shows all of a provider without any", () => {
    const more = { openai: { ...offers.openai, models: ["big", "image", "small", "speech"] }, other: offers.other };
    const first = (value: string) => groupsOf(more, value, providers).map((group) => [group.first, group.rest]);
    expect(first("")).toEqual([[["openai/big", "openai/small"], ["openai/image", "openai/speech"]], [["other/org/big"], []]]);
    expect(first("openai/speech")[0]).toEqual([["openai/big", "openai/small", "openai/speech"], ["openai/image"]]);
  });

  it("searches every model by its name or its provider's", () => {
    const more = { openai: { ...offers.openai, models: ["big", "Image", "small"] }, other: offers.other };
    const found = (query: string) => groupsOf(more, "", providers, query).map((group) => [group.first, group.rest]);
    expect(found(" image ")).toEqual([[["openai/Image"], []]]);
    expect(found("big")).toEqual([[["openai/big"], []], [["other/org/big"], []]]);
    expect(found("other")).toEqual([[["other/org/big"], []]]);
    expect(found("nothing")).toEqual([]);
  });

  it("keeps the providers in one order, whichever key was stored first", () => {
    const names = (value: string) => groupsOf({ old: offers.other, other: offers.other, openai: offers.openai }, value, providers).map((group) => group.name);
    expect(names("")).toEqual(["OpenAI", "Other", "old"]);
    expect(names("other/org/big")).toEqual(["OpenAI", "Other", "old"]);
  });

  it("prices each step on its own model, and no total while a part is unknown", () => {
    const draft = { main: "openai/small", plan: "openai/big", code: "", review: "" };
    expect(stepCost(offers, draft, "plan")).toBe(0.2);
    expect(stepCost(offers, draft, "code")).toBe(0.14);
    expect(runCost(offers, draft)).toBeCloseTo(0.36);
    // No run got to the review, and a model without a price.
    expect(stepCost(offers, { ...draft, review: "openai/big" }, "review")).toBeNull();
    expect(runCost(offers, { ...draft, review: "openai/big" })).toBeNull();
    expect(stepCost(offers, draftOf(project), "review")).toBeUndefined();
    expect(runCost(offers, draftOf(project))).toBeNull();
    // A provider that did not answer says nothing about a price.
    expect(stepCost({ openai: offers.openai }, draftOf(project), "review")).toBeNull();
  });
});

describe("the models of one run", () => {
  const big = { provider: "openai", model: "big" };

  it("uses the run's own model for a step, else the project's for it, else its main one", () => {
    expect(runDraft(draftOf(project), { code: big })).toEqual({ main: "openai/small", plan: "openai/small", code: "openai/big", review: "other/org/big" });
  });

  it("prices only the steps that are still to come", () => {
    expect(runCost(offers, runDraft(draftOf(project), { code: big }), ["code"])).toBe(1);
    expect(runCost(offers, runDraft(draftOf(project), {}), ["plan", "code"])).toBeCloseTo(0.16);
  });

  it("sends only what changed in the steps the decision is about", () => {
    expect(changedModels({}, { plan: big, code: big }, ["code", "review"])).toEqual({ code: big });
    expect(changedModels({ code: big }, {}, ["code", "review"])).toEqual({ code: null });
    expect(changedModels({ code: big }, { code: big }, ["code", "review"])).toBeUndefined();
  });
});
