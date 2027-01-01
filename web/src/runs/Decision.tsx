import { useState } from "react";
import { decide } from "../shared/api";
import { changedModels, Step } from "../setup/models";
import { Answer, answersState, joinFeedback, LineNote, PlanQuestion, Run } from "./model";
import { ModelsForRun } from "./RunModels";

type Choice = "approve" | "changes" | "reject";

// The relay passes a comment of at most this many characters.
const LIMIT = 2000;

const OPTIONS: Array<{ id: Choice; label: string; plan: string; publish: string }> = [
  { id: "approve", label: "Approve", plan: "Start the run. Nothing is published yet.", publish: "Publish the change" },
  { id: "changes", label: "Request changes", plan: "The agent writes a new plan, then asks you again", publish: "The agent revises, then asks you again" },
  { id: "reject", label: "Reject", plan: "End the run; it cannot be restarted", publish: "End the run; it cannot be restarted" },
];

/** Decides the approval a run waits on: the same decisions as /approve, /reject or feedback on the ticket. */
export const Decision = ({ id, run, pending, questions, answers, onAsk, publishing, notes, onRemoveNote, onSent }: { id: string; run: Run; pending: { type: "plan" | "publish"; snapshotHash: string }; questions: PlanQuestion[]; answers: Answer[]; onAsk: () => void; publishing: string; notes: LineNote[]; onRemoveNote: (index: number) => void; onSent: () => void }) => {
  // Answering is already a step towards approving, and nothing is sent before every question has an answer.
  const [choice, setChoice] = useState<Choice | null>(questions.length ? "approve" : null);
  const [comment, setComment] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [own, setOwn] = useState(run.models ?? {});

  // Line comments on the plan go out with a request for changes only.
  const text = choice === "changes" ? joinFeedback(notes, comment) : comment.trim();
  const tooLong = text.length > LIMIT;
  const { open, replans } = answersState(questions, answers);
  // What the decision starts: the change, or a new plan. A finished change starts neither.
  const steps: Step[] = pending.type === "publish" || choice === "reject" ? [] : choice === "changes" || (choice === "approve" && replans) ? ["plan"] : ["code", "review"];
  const asks = choice === "approve" && open > 0;
  const ready = (choice === "approve" && !open) || choice === "reject" || (choice === "changes" && text !== "" && !tooLong);
  const submitLabel = { approve: pending.type === "plan" ? (open ? `Answer ${open} more ${open === 1 ? "question" : "questions"}` : replans ? "Send answers for a new plan" : "Approve the plan") : "Approve and publish", changes: "Send feedback", reject: "Reject the run" }[choice ?? "approve"];

  const send = async () => {
    if (!choice || !ready) return;
    setBusy(true);
    setError(null);
    try {
      await decide(id, pending.type, {
        approved: choice === "approve",
        snapshotHash: pending.snapshotHash,
        ...(choice === "changes" ? { revise: true } : {}),
        ...(choice === "approve" && questions.length ? { answers } : {}),
        ...(text ? { comment: text } : {}),
        models: changedModels(run.models ?? {}, own, steps),
      });
      setSent(true);
    } catch (failed) {
      setError((failed as Error).message);
      setConfirming(false);
    } finally {
      setBusy(false);
      // Read the run again either way: it moved on, or what was approved has changed since this page read it.
      onSent();
    }
  };
  // Rejecting stops the run, so it asks once more; the other decisions are already deliberate (a choice, then the button).
  const submit = () => (choice === "reject" ? setConfirming(true) : send());
  const pick = (next: Choice) => {
    // A note written for one decision must not go out with another, such as feedback as a reject reason.
    if (next !== choice) setComment("");
    setChoice(next);
    setConfirming(false);
    setError(null);
  };

  if (sent) return <p role="status" className="muted">Sent. The run moves on in a moment.</p>;
  return (
    <section className="decision" aria-label="Your decision">
      <div className="head">
        <h2>Your decision</h2>
        <span className="chip warn">Waiting for you</span>
      </div>
      <p className="sub">{pending.type === "plan" ? questions.length ? open ? "The plan has questions only you can answer." : "You answered every question of the plan." : "Approving starts the run." : publishing}</p>
      {error && <p role="alert" className="notice danger">{error}</p>}
      {choice === "changes" && tooLong && <p role="alert" className="notice danger">That is {text.length - LIMIT} characters over what one request can carry. Shorten a comment.</p>}
      <fieldset disabled={busy}>
        <legend className="sr">Decision</legend>
        {OPTIONS.map((option) => (
          <label key={option.id} className={`opt${choice === option.id ? " on" : ""}${option.id === "reject" ? " bad" : ""}`}>
            <input type="radio" name={`decision-${id}`} checked={choice === option.id} onChange={() => pick(option.id)} />
            <span>
              <strong>{option.label}</strong>
              <span className="sub">{option.id === "approve" && open ? "Answer the questions first" : option.id === "approve" && replans ? "Your answers change the plan: the agent rewrites it, then asks you again" : option[pending.type]}</span>
            </span>
          </label>
        ))}
        {notes.length > 0 && (
          <div className="notes">
            <p className="sub">{choice === "changes" ? "Your comments on the plan, sent with this request" : "Your comments on the plan, kept until you choose Request changes"}</p>
            <ul>
              {notes.map((note, index) => (
                <li key={index}>
                  <span className="sub">On {note.part}{note.line ? `: ${note.line.length > 60 ? `${note.line.slice(0, 60).trimEnd()}…` : note.line}` : ""}</span>
                  {note.text}
                  <button type="button" className="ghost" onClick={() => onRemoveNote(index)}>Remove</button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {steps.length > 0 && <ModelsForRun run={run} steps={steps} own={own} onChange={setOwn} />}
        <label className="field" htmlFor={`comment-${id}`}>{choice === "changes" ? (notes.length ? "Anything else to change" : "What to change (required)") : choice === "reject" ? "Why (optional)" : "Comment (optional)"}</label>
        <textarea id={`comment-${id}`} rows={3} maxLength={2000} value={comment} onChange={(event) => setComment(event.target.value)} />
      </fieldset>
      {confirming ? (
        <div role="alertdialog" aria-label="Confirm reject" className="confirm">
          <p>This ends the run. It cannot be restarted.</p>
          <div className="buttons">
            <button type="button" className="danger" disabled={busy} onClick={send}>Yes, reject the run</button>
            <button type="button" disabled={busy} onClick={() => setConfirming(false)}>Back</button>
          </div>
        </div>
      ) : (
        <button type="button" className={`submit${choice === "reject" ? " danger" : choice ? " primary" : ""}`} disabled={busy || !(ready || asks)} onClick={asks ? onAsk : submit}>
          {choice ? submitLabel : "Choose a decision"}
        </button>
      )}
    </section>
  );
};
