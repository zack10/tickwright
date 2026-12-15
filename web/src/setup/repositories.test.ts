import { describe, expect, it } from "vitest";
import { stateOf } from "./repositories";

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
