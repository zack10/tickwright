import { useState } from "react";
import { criteriaOf, LineNote, Run } from "./model";

/** One line of the plan, with a comment box when the person can still ask for changes. */
const Line = ({ line, isNew, noted, canComment, onNote }: { line: string; isNew: boolean; noted: boolean; canComment: boolean; onNote: (line: string, text: string) => void }) => {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const save = () => {
    if (draft.trim()) onNote(line, draft.trim());
    setDraft("");
    setOpen(false);
  };
  return (
    <li className={`planline${isNew ? " new" : ""}${noted ? " noted" : ""}`}>
      <div className="row">
        <span>
          {isNew && <span className="chip accent">New</span>} {line}
        </span>
        {canComment && !open && (
          <button type="button" className="ghost" onClick={() => setOpen(true)} aria-label={`Comment on: ${line.slice(0, 60)}`}>
            {noted ? "Add another" : "Comment"}
          </button>
        )}
      </div>
      {open && (
        <div className="notebox">
          <textarea rows={3} maxLength={500} autoFocus aria-label="Your comment on this line" value={draft} onChange={(event) => setDraft(event.target.value)} />
          <div className="buttons">
            <button type="button" onClick={() => setOpen(false)}>Cancel</button>
            <button type="button" className="primary" disabled={!draft.trim()} onClick={save}>Add to feedback</button>
          </div>
        </div>
      )}
    </li>
  );
};

/**
 * A run's plan, version by version. On the newest version, while it waits for a decision, a line can be commented on;
 * the comments go out together with the request for changes (Decision).
 */
export const PlanView = ({ plans, canComment, notes, onNote }: { plans: Run["plans"]; canComment: boolean; notes: LineNote[]; onNote: (line: string, text: string) => void }) => {
  const versions = [...plans].sort((a, b) => a.version - b.version);
  const newest = versions[versions.length - 1];
  const [chosen, setChosen] = useState<number | null>(null);
  const plan = versions.find((candidate) => candidate.version === chosen) ?? newest;
  if (!plan) return <p className="muted">No plan has been written yet.</p>;
  const before = versions.filter((candidate) => candidate.version < plan.version).pop();
  const earlier = new Set(before ? criteriaOf(before) : []);
  const isNewest = plan === newest;
  const commented = (line: string) => notes.some((note) => note.line === line);
  return (
    <div className="planview">
      <div className="tabs" role="tablist" aria-label="Plan versions">
        {versions.map((candidate) => (
          <button key={candidate.version} type="button" role="tab" aria-selected={candidate === plan} onClick={() => setChosen(candidate.version)}>
            v{candidate.version}
            {candidate === newest ? " · newest" : ""}
          </button>
        ))}
      </div>
      {!isNewest && <p className="muted">An earlier version, kept to read. Comments go on the newest.</p>}
      <p className="lead">{plan.summary}</p>
      <h3 className="label">What it should do</h3>
      <ol>
        {criteriaOf(plan).map((line) => (
          <Line key={`${plan.version}-${line}`} line={line} isNew={!!before && !earlier.has(line)} noted={commented(line)} canComment={canComment && isNewest} onNote={onNote} />
        ))}
      </ol>
      {canComment && isNewest && <p className="muted">Comments are sent together when you choose Request changes.</p>}
    </div>
  );
};
