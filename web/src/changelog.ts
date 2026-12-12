export interface Change {
  title: string;
  detail: string;
}

export interface Release {
  /** null: merged since the last release, not released yet. */
  version: string | null;
  date: string;
  /** The paragraphs above the first group, the upgrade note apart. */
  intro: string[];
  upgrade: string | null;
  groups: Array<{ kind: string; changes: Change[] }>;
  total: number;
}

// Set when the page is built (vite.config.ts): the text of CHANGELOG.md.
declare global {
  const __CHANGELOG__: string;
}

const UPGRADE = "**Before upgrading:**";

/** An entry's bold lead is its headline; one without a lead is all headline. */
const change = (line: string): Change => {
  const lead = /^\*\*(.+?)\*\*\s*(.*)$/.exec(line);
  if (!lead) return { title: line, detail: "" };
  const [, title, rest] = lead;
  // A lead that ends mid-sentence ("…in a run's steps,") is carried on by the detail.
  return { title: title.replace(/[.,]$/, ""), detail: rest && title.endsWith(",") ? `…${rest}` : rest };
};

/** CHANGELOG.md (Keep a Changelog) as the releases that hold something, newest first. */
export const parseChangelog = (text: string): Release[] =>
  text
    .replace(/\r\n/g, "\n")
    .split(/^## /m)
    .slice(1)
    .flatMap((block) => {
      const head = /^\[([^\]]+)\](?: - (\S+))?/.exec(block);
      if (!head) return [];
      const [above, ...parts] = block.slice(block.indexOf("\n") + 1).split(/^### /m);
      const paragraphs = above.split("\n").filter((line) => line.trim() && !/^\[[^\]]+\]: /.test(line));
      const groups = new Map<string, Change[]>();
      // A kind headed twice (two merges each adding their own "Added") is one group.
      for (const part of parts) {
        const [kind, ...lines] = part.split("\n");
        const changes = lines.filter((line) => line.startsWith("- ")).map((line) => change(line.slice(2)));
        const name = kind.trim() === "Added" ? "New" : kind.trim();
        if (changes.length) groups.set(name, [...(groups.get(name) ?? []), ...changes]);
      }
      const total = [...groups.values()].reduce((sum, changes) => sum + changes.length, 0);
      if (!total) return [];
      const upgrade = paragraphs.find((line) => line.startsWith(UPGRADE));
      return [
        {
          version: head[1] === "Unreleased" ? null : head[1],
          date: head[2] ?? "",
          intro: paragraphs.filter((line) => line !== upgrade),
          upgrade: upgrade ? upgrade.slice(UPGRADE.length).trim() : null,
          groups: [...groups].map(([kind, changes]) => ({ kind, changes })),
          total,
        },
      ];
    });
