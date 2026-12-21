import { describe, expect, it } from "vitest";
import { snapshot } from "./answers";

describe("whether a saved ticket source was changed", () => {
  const saved = snapshot({ boardId: "b1", eligibleLists: ["Ready", "Todo"] }, "sam,kim");
  it("is not when the same choices are made in another order", () => {
    expect(snapshot({ eligibleLists: ["Todo", "Ready"], boardId: "b1" }, " kim, sam")).toBe(saved);
    expect(snapshot({ boardId: "b1", eligibleLists: ["Ready", "Todo"], token: "" }, "sam,kim")).toBe(saved);
  });
  it("is when a choice, an approver or a secret differs", () => {
    expect(snapshot({ boardId: "b1", eligibleLists: ["Ready"] }, "sam,kim")).not.toBe(saved);
    expect(snapshot({ boardId: "b1", eligibleLists: ["Ready", "Todo"] }, "sam")).not.toBe(saved);
    expect(snapshot({ boardId: "b1", eligibleLists: ["Ready", "Todo"], token: "new" }, "sam,kim")).not.toBe(saved);
  });
  it("is when only a task type's labels differ, and not when they are the same in another order", () => {
    const typed = snapshot({ boardId: "b1" }, "", { feature: "enhancement, feature", refactor: "" });
    expect(snapshot({ boardId: "b1" }, "", { feature: "feature,enhancement" })).toBe(typed);
    expect(snapshot({ boardId: "b1" }, "", { feature: "feature" })).not.toBe(typed);
    expect(snapshot({ boardId: "b1" }, "")).not.toBe(typed);
  });
});
