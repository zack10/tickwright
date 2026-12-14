import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { staticFile } from "../../static";

describe("the files the production page serves", () => {
  const base = mkdtempSync(path.join(tmpdir(), "page-"));
  const root = path.join(base, "dist");
  mkdirSync(path.join(root, "assets"), { recursive: true });
  writeFileSync(path.join(root, "index.html"), "<html></html>");
  writeFileSync(path.join(root, "assets", "index-abc.js"), "1");
  writeFileSync(path.join(base, "secret.txt"), "secret");

  it("answers the page for / and an asset by name, and lets only the asset be cached", async () => {
    expect(await staticFile(root, "/")).toMatchObject({ type: "text/html; charset=utf-8", cache: "no-cache" });
    expect(await staticFile(root, "/assets/index-abc.js?x=1")).toMatchObject({ type: "text/javascript; charset=utf-8", cache: expect.stringContaining("immutable") });
  });

  it("answers nothing for a path that leaves the build folder, however it is written", async () => {
    for (const url of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/../../secret.txt", "/assets/%2e%2e/%2e%2e/secret.txt", "//../secret.txt", "/index.html%00.png", "/%zz"])
      expect(await staticFile(root, url)).toBeNull();
  });

  it("answers nothing for a missing file or a folder", async () => {
    for (const url of ["/nope.js", "/assets", "/assets/"]) expect(await staticFile(root, url)).toBeNull();
  });
});
