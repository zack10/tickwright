import { useEffect, useMemo, useState } from "react";
import { colour, languageOf } from "./highlight";
import { Icon } from "./Icon";
import { DiffFile } from "./model";

// Every language it knows, so none is picked here. Loaded only when a diff is shown: it is large.
const load = () => import("lowlight").then(({ all, createLowlight }) => createLowlight(all));
let loading: ReturnType<typeof load> | undefined;
type Highlighter = Awaited<ReturnType<typeof load>>;

const File = ({ file, highlighter }: { file: DiffFile; highlighter?: Highlighter }) => {
  const tokens = useMemo(() => {
    const language = languageOf(file.path);
    return highlighter?.registered(language) ? colour(file.lines, (code) => highlighter.highlight(language, code)) : undefined;
  }, [file.path, file.lines, highlighter]);

  return (
    <details open className="file">
      <summary className="filename mono">
        <span className="fold">
          <Icon name="chevron" />
        </span>
        <span className="path">{file.path}</span>
        <span className="muted">
          {file.kind} · +{file.added} −{file.removed}
        </span>
      </summary>
      <div className="scroll">
        <div className="lines mono">
          {file.lines.map((line, index) => (
            <div key={index} className={`line ${line.type}`}>
              <span className="num">{line.old}</span>
              <span className="num">{line.new}</span>
              <span className="sign" aria-hidden="true">
                {line.type === "add" ? "+" : line.type === "del" ? "−" : ""}
              </span>
              <span className="code">
                {tokens?.get(line)?.map((token, part) => (
                  <span key={part} className={token.className}>
                    {token.text}
                  </span>
                )) ?? line.text}
              </span>
            </div>
          ))}
        </div>
      </div>
    </details>
  );
};

/** The change: every file under its own name, in one scroll, each of which folds away. */
export const DiffView = ({ files, truncated }: { files: DiffFile[]; truncated: boolean }) => {
  const [highlighter, setHighlighter] = useState<Highlighter>();
  useEffect(() => {
    // Without it the diff still reads, in one colour.
    (loading ??= load()).then(setHighlighter, () => (loading = undefined));
  }, []);

  return (
    <>
      {truncated && <p className="notice warn">The diff is too long to show whole.</p>}
      {files.map((file) => (
        <File key={file.path} file={file} highlighter={highlighter} />
      ))}
    </>
  );
};
