import { useState } from "react";
import { parseDiff } from "./model";

/** The change, laid out as the change approval screen of the design: files on the left, one file's lines on the right. */
export const DiffView = ({ diff, truncated }: { diff: string; truncated: boolean }) => {
  const [picked, setPicked] = useState(0);
  const files = parseDiff(diff);
  const current = files[picked] ?? files[0];
  if (!current) return null;
  const added = files.reduce((total, file) => total + file.added, 0);
  const removed = files.reduce((total, file) => total + file.removed, 0);

  return (
    <div className="columns change">
      <section aria-label="Changed files" className="card steps">
        <h2 className="label">Changed files · {files.length}</h2>
        {files.map((file, index) => (
          <button key={file.path} type="button" aria-pressed={file === current} onClick={() => setPicked(index)}>
            <span className="name mono">
              {file.path}
              <span className="sub">
                {file.kind} · +{file.added} −{file.removed}
              </span>
            </span>
          </button>
        ))}
        <p className="sub total">
          +{added} −{removed} in {files.length} {files.length === 1 ? "file" : "files"}{truncated ? ". The diff is too long to show whole." : ""}
        </p>
      </section>
      <section aria-label="Diff" className="card diff">
        <div className="filename mono">{current.path}</div>
        <div className="scroll">
          <div className="lines mono">
            {current.lines.map((line, index) => (
              <div key={index} className={`line ${line.type}`}>
                <span className="num">{line.old}</span>
                <span className="num">{line.new}</span>
                <span className="sign" aria-hidden="true">
                  {line.type === "add" ? "+" : line.type === "del" ? "−" : ""}
                </span>
                <span className="code">{line.text}</span>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
};
