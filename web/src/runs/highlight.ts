// Colours for a diff. The highlighter gives a tree, not HTML, so code from a repository stays text.
import type { DiffLine } from "./model";

export interface Token {
  text: string;
  className?: string;
}

interface Node {
  type: string;
  value?: string;
  properties?: object;
  children?: Node[];
}

/** The name the highlighter may know a file by: its extension, or the whole name (Makefile, Dockerfile). */
export const languageOf = (path: string) => path.split("/").pop()!.toLowerCase().split(".").pop()!;

const tokenLines = (tree: Node) => {
  const lines: Token[][] = [[]];
  const walk = (node: Node, className?: string) => {
    if (node.type === "text")
      node.value!.split("\n").forEach((text, index) => {
        if (index) lines.push([]);
        if (text) lines[lines.length - 1].push({ text, className });
      });
    const own = (node.properties as { className?: string[] } | undefined)?.className?.join(" ");
    node.children?.forEach((child) => walk(child, own ?? className));
  };
  walk(tree);
  return lines;
};

/**
 * Colours each hunk's old and new side whole, so a comment or string over several lines stays one.
 * A hunk that starts inside one is still coloured as code: the diff does not hold what came before.
 */
export const colour = (lines: DiffLine[], highlight: (code: string) => Node) => {
  const tokens = new Map<DiffLine, Token[]>();
  let hunk: DiffLine[] = [];
  const flush = () => {
    for (const skip of ["add", "del"]) {
      const side = hunk.filter((line) => line.type !== skip);
      const coloured = tokenLines(highlight(side.map((line) => line.text).join("\n")));
      side.forEach((line, index) => tokens.set(line, coloured[index] ?? []));
    }
    hunk = [];
  };
  for (const line of lines)
    if (line.type === "hunk") flush();
    else hunk.push(line);
  flush();
  return tokens;
};
