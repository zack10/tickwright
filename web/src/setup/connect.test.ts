import { describe, expect, it } from "vitest";
import { posted } from "./connect";

describe("an answer posted back by a connect popup", () => {
  it("is taken whether it comes bare or inside an object", () => {
    expect(posted("t0k", "token")).toEqual({ value: "t0k" });
    expect(posted({ token: "t0k" }, "token")).toEqual({ value: "t0k" });
  });
  it("reports a refusal or an empty answer instead of filling the field", () => {
    expect(posted({ error: "Token request rejected" }, "token")).toEqual({ error: "Token request rejected" });
    expect(posted({ token: "" }, "token").value).toBeUndefined();
    expect(posted("", "token").value).toBeUndefined();
    expect(posted(null, "token").value).toBeUndefined();
  });
});
