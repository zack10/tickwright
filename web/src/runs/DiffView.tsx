import { useEffect, useMemo, useState } from "react";
import { colour, languageOf } from "./highlight";
import { Icon } from "../shared/Icon";
import { DiffFile, DiffLine } from "./model";

// Every language it knows, so none is picked here. Loaded only when a diff is shown: it is large.
const load = () => import("lowlight").then(({ all, createLowlight }) => createLowlight(all));
let loading: ReturnType<typeof load> | undefined;
type Highlighter = Awaited<ReturnType<typeof load>>;

const useHighlighter = () => {
  const [highlighter, setHighlighter] = useState<Highlighter>();
  useEffect(() => {
    // Without it the code still reads, in one colour.
    (loading ??= load()).then(setHighlighter, () => (loading = undefined));
  }, []);
  return highlighter;
};

/** Lines of code, coloured by the file's name. Only the number columns its lines have are shown. */
export const CodeLines = ({ path, lines }: { path: string; lines: DiffLine[] }) => {
  const highlighter = useHighlighter();
  const tokens = useMemo(() => {
    const language = languageOf(path);
    return highlighter?.registered(language) ? colour(lines, (code) => highlighter.highlight(language, code)) : undefined;
  }, [path, lines, highlighter]);
  const [old, now] = [lines.some((line) => line.old), lines.some((line) => line.new)];
  return (
    <div className="scroll">
      <div className="lines mono">
        {lines.map((line, index) => (
          <div key={index} className={`line ${line.type}`}>
            {old && <span className="num">{line.old}</span>}
            {now && <span className="num">{line.new}</span>}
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
  );
};

const File = ({ file }: { file: DiffFile }) => {
  const [open, setOpen] = useState(true);

  // A button, not <details>: with that, a person's wheel stuck part way through the files (Edge 158, never reproduced).
  return (
    <div className="file">
      <button className="filename mono" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="fold">
          <Icon name="chevron" />
        </span>
        <span className="path">{file.path}</span>
        <span className="muted">
          {file.kind} · +{file.added} −{file.removed}
        </span>
      </button>
      {open && <CodeLines path={file.path} lines={file.lines} />}
    </div>
  );
};

/** The change: every file under its own name, in one scroll, each of which folds away. */
export const DiffView = ({ files, truncated }: { files: DiffFile[]; truncated: boolean }) => (
  <>
    {truncated && <p className="notice warn">The diff is too long to show whole.</p>}
    {files.map((file) => (
      <File key={file.path} file={file} />
    ))}
  </>
);
