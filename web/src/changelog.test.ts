import { describe, expect, it } from "vitest";
import { parseChangelog } from "./changelog";

const log = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "## [0.2.0] - 2026-02-01",
  "",
  "A bigger one.",
  "",
  "**Before upgrading:** add the setting.",
  "",
  "### Added",
  "",
  "- **A page.** It lists things.",
  "",
  "### Fixed",
  "",
  "- No lead here.",
  "",
  "### Added",
  "",
  "- **It reads \"rejected\",** in red.",
  "",
  "[Unreleased]: https://example.test",
].join("\r\n");

describe("parseChangelog", () => {
  it("lists only releases that hold something, with repeated kinds joined and Added called New", () => {
    const [release, ...rest] = parseChangelog(log);
    expect(rest).toEqual([]);
    expect(release).toMatchObject({ version: "0.2.0", date: "2026-02-01", intro: ["A bigger one."], upgrade: "add the setting.", total: 3 });
    expect(release.groups.map((group) => [group.kind, group.changes.length])).toEqual([["New", 2], ["Fixed", 1]]);
  });

  it("splits an entry into its bold headline and the rest", () => {
    const [added, fixed] = parseChangelog(log)[0].groups;
    expect(added.changes).toEqual([
      { title: "A page", detail: "It lists things." },
      { title: 'It reads "rejected"', detail: "…in red." },
    ]);
    expect(fixed.changes).toEqual([{ title: "No lead here.", detail: "" }]);
  });

  it("shows what is merged and not released as a release with no version", () => {
    expect(parseChangelog("## [Unreleased]\n\n### Added\n\n- **New thing.**\n")[0]).toMatchObject({ version: null, date: "", total: 1 });
  });

  it("reads the project's own changelog, which the build puts in the page", () => {
    const releases = parseChangelog(__CHANGELOG__);
    expect(releases.length).toBeGreaterThanOrEqual(3);
    expect(releases.every((release) => release.total > 0)).toBe(true);
  });
});
