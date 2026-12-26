import { ReactNode, useState } from "react";
import { LineNote, planParts, questionLine, riskTone, Run, taskHelp, taskOf, taskTone, withoutSharedIndent } from "./model";

type OnNote = (part: string, line: string, text: string) => void;

/** One commentable line of the plan, with a comment box when the person can still ask for changes. */
const Line = ({ part, line, mono, noted, canComment, onNote, children }: { part: string; line: string; mono?: boolean; noted: boolean; canComment: boolean; onNote: OnNote; children?: ReactNode }) => {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const save = () => {
    if (draft.trim()) onNote(part, line, draft.trim());
    setDraft("");
    setOpen(false);
  };
  return (
    <li className={`planline${noted ? " noted" : ""}`}>
      <div className="row">
        {children ?? <span className={mono ? "mono" : undefined}>{line}</span>}
        {canComment && !open && (
          <button type="button" className="ghost" onClick={() => setOpen(true)} aria-label={`Comment on ${part}`}>
            {noted ? "Add another" : "Comment"}
          </button>
        )}
      </div>
      {open && (
        <div className="notebox">
          <textarea rows={3} maxLength={500} autoFocus aria-label={`Your comment on ${part}`} value={draft} onChange={(event) => setDraft(event.target.value)} />
          <div className="buttons">
            <button type="button" onClick={() => setOpen(false)}>Cancel</button>
            <button type="button" className="primary" disabled={!draft.trim()} onClick={save}>Add to feedback</button>
          </div>
        </div>
      )}
    </li>
  );
};

/** A titled list of lines, each commentable as "<part> <number>" (or just "<part>" when it is a list of files). */
const Section = ({ title, part, numbered, items, mono, notes, canComment, onNote }: { title: string; part: string; numbered: boolean; items: string[]; mono?: boolean; notes: LineNote[]; canComment: boolean; onNote: OnNote }) =>
  items.length ? (
    <>
      <h3 className="label">{title}</h3>
      <ol>
        {items.map((line, index) => {
          const name = numbered ? `${part} ${index + 1}` : part;
          return <Line key={`${name}-${line}`} part={name} line={line} mono={mono} noted={notes.some((note) => note.part === name && note.line === line)} canComment={canComment} onNote={onNote} />;
        })}
      </ol>
    </>
  ) : null;

/** A changed line as a diff: the line stays unmarked when the plan only adds others beside it. */
const lineDiff = (line: string, changed: string) => {
  const { before, after } = withoutSharedIndent(line, changed);
  const next = after === "" ? [] : after.split("\n");
  return [
    ...(next.includes(before) ? [] : [["del", "−", before] as const]),
    ...next.map((code) => (code === before ? (["ctx", " ", code] as const) : (["add", "+", code] as const))),
  ];
};

export const LineChange = ({ where, before, after }: { where: string; before: string; after: string }) => (
  <div className="testchange mono">
    <div>{where}</div>
    <div className="scroll">
      {lineDiff(before, after).map(([type, sign, code], row) => (
        <div key={row} className={`line ${type}`}>
          <span className="sign">{sign}</span>
          <span className="code">{code}</span>
        </div>
      ))}
    </div>
  </div>
);

/** The locked lines the plan asks to change (existing tests, dependency files), each as it is now and as it would become. */
const LineChanges = ({ title, part, changes, notes, canComment, onNote }: { title: string; part: string; changes: ReturnType<typeof planParts>["testsToChange"]; notes: LineNote[]; canComment: boolean; onNote: OnNote }) =>
  changes.length ? (
    <>
      <h3 className="label">{title}</h3>
      <ol>
        {changes.map(({ where, before, after, note }, index) => {
          const name = `${part} ${index + 1}`;
          return (
            <Line key={`${name}-${note}`} part={name} line={note} noted={notes.some((made) => made.part === name && made.line === note)} canComment={canComment} onNote={onNote}>
              <LineChange where={where} before={before} after={after} />
            </Line>
          );
        })}
      </ol>
    </>
  ) : null;

/** The risk a plan gives itself, with what that word is worth. */
export const RiskChip = ({ risk }: { risk: string }) => (
  <span className="chipinfo">
    <span className={`chip ${riskTone(risk)}`} tabIndex={0} aria-describedby="risk-help">
      Risk: {risk}
    </span>
    <span id="risk-help" role="tooltip" className="tip">
      The model's own estimate of how likely this change is to break something. Nothing defines or checks it, and nothing in the run depends on it. Judge the plan by its examples, not by this word.
    </span>
  </span>
);

/**
 * A run's plan, version by version. On the newest version, while it waits for a decision, each part can be commented on;
 * the comments go out together with the request for changes (Decision), each saying which part it is about.
 */
export const PlanView = ({ plans, taskType, canComment, asking, notes, onNote }: { plans: Run["plans"]; taskType: string | null; canComment: boolean; asking: boolean; notes: LineNote[]; onNote: OnNote }) => {
  const versions = [...plans].sort((a, b) => a.version - b.version);
  const newest = versions[versions.length - 1];
  const [chosen, setChosen] = useState<number | null>(null);
  const plan = versions.find((candidate) => candidate.version === chosen) ?? newest;
  if (!plan) return <p className="muted">No plan has been written yet.</p>;
  const isNewest = plan === newest;
  const parts = planParts(plan);
  const task = taskOf(taskType, plan, versions[versions.indexOf(plan) - 1]);
  const open = canComment && isNewest;
  const common = { notes, canComment: open, onNote };
  return (
    <div className="planview">
      <div className="tabs" role="tablist" aria-label="Plan versions">
        {versions.map((candidate) => (
          <button key={candidate.version} type="button" role="tab" aria-selected={candidate === plan} onClick={() => setChosen(candidate.version)}>
            v{candidate.version}
            {candidate === newest ? " · newest" : ""}
          </button>
        ))}
        <span className="chipinfo">
          <span className={`chip ${taskTone(task.type)}`} tabIndex={0} aria-describedby="task-help">
            Task: {task.text}
          </span>
          <span id="task-help" role="tooltip" className="tip">
            {taskHelp(taskType, parts.taskType)}
          </span>
        </span>
        {parts.risk && <RiskChip risk={parts.risk} />}
      </div>
      {!isNewest && <p className="muted">An earlier version, kept to read. Comments go on the newest.</p>}
      <h3 className="label">Summary</h3>
      <ol>
        <Line part="the summary" line={parts.summary} noted={notes.some((note) => note.part === "the summary")} canComment={open} onNote={(part, _line, text) => onNote(part, "", text)} />
      </ol>
      <Section title="Kind of task it proposes" part="the kind of task" numbered={false} items={!taskType && parts.taskType ? [[parts.taskType, parts.taskTypeReason].filter(Boolean).join(": ")] : []} {...common} />
      <Section title="Questions to answer before it starts" part="question" numbered items={asking && isNewest ? [] : parts.decisions.map(questionLine)} {...common} />
      <Section title="What you already answered" part="your answer" numbered items={parts.answered} {...common} />
      <Section title="Worth knowing" part="note" numbered items={parts.questions} {...common} />
      <Section title="What it should do" part="example" numbered items={parts.examples} {...common} />
      <Section title="Files it expects to change" part="file" numbered={false} items={parts.files} mono {...common} />
      <Section title="Existing tests of that code" part="existing tests" numbered={false} items={parts.testedBy} {...common} />
      <Section title="How it will be tested" part="test strategy" numbered items={parts.tests} {...common} />
      <LineChanges title="Existing tests it needs to change (approving allows only these lines)" part="test change" changes={parts.testsToChange} {...common} />
      <LineChanges title="Dependency lines it changes (approving installs only these, before the code changes)" part="dependency change" changes={parts.dependencyChanges} {...common} />
      {open && <p className="muted">Comments are sent together when you choose Request changes.</p>}
    </div>
  );
};
