import { describe, expect, it } from "vitest";
import { fromGithub, newAppUrl } from "./github";

describe("coming back from GitHub", () => {
  it("takes a code only with the state this tab sent", () => {
    expect(fromGithub("?code=abc&state=s1", "s1")).toEqual({ code: "abc" });
    expect(fromGithub("?code=abc&state=s2", "s1")).toEqual({ refused: true });
    expect(fromGithub("?code=abc", null)).toEqual({ refused: true });
    expect(fromGithub("?installation_id=4&setup_action=install", "s1")).toEqual({});
  });
  it("posts to the organization's page when one is named", () => {
    expect(newAppUrl("", "s")).toBe("https://github.com/settings/apps/new?state=s");
    expect(newAppUrl("acme", "s")).toBe("https://github.com/organizations/acme/settings/apps/new?state=s");
  });
});
