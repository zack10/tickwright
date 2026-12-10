import { useState } from "react";
import { decide } from "./api";

type Ask = "approve" | "changes" | "reject" | null;

/** Decides the approval a run waits on: the same decision as /approve, /reject or feedback on the ticket. */
export const Decision = ({ id, pending, publishing, onSent }: { id: string; pending: { type: "plan" | "publish"; snapshotHash: string }; publishing: string; onSent: () => void }) => {
  const [ask, setAsk] = useState<Ask>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async (decision: { approved: boolean; comment?: string; revise?: boolean }) => {
    setBusy(true);
    setError(null);
    try {
      await decide(id, pending.type, { ...decision, snapshotHash: pending.snapshotHash });
      setSent(true);
    } catch (failed) {
      setError((failed as Error).message);
    } finally {
      setBusy(false);
      // Read the run again either way: it moved on, or what was approved has changed since this page read it.
      onSent();
    }
  };
  const open = (next: Ask) => {
    setAsk(next);
    setComment("");
    setError(null);
  };
  const approve = () => (pending.type === "plan" ? send({ approved: true }) : open("approve"));

  if (sent) return <p role="status" className="muted">Sent. The run moves on in a moment.</p>;
  return (
    <div className="decision">
      <p className="sub">{pending.type === "plan" ? "Decide on this plan" : "Decide on this change"}</p>
      {error && <p role="alert" className="notice danger">{error}</p>}
      {!ask && (
        <div className="buttons">
          <button type="button" className="primary" disabled={busy} onClick={approve}>Approve</button>
          <button type="button" disabled={busy} onClick={() => open("changes")}>Request changes</button>
          <button type="button" className="danger" disabled={busy} onClick={() => open("reject")}>Reject</button>
        </div>
      )}
      {ask === "approve" && (
        <>
          <p>{publishing}</p>
          <div className="buttons">
            <button type="button" className="primary" disabled={busy} onClick={() => send({ approved: true })}>Approve and publish</button>
            <button type="button" disabled={busy} onClick={() => open(null)}>Back</button>
          </div>
        </>
      )}
      {(ask === "changes" || ask === "reject") && (
        <>
          <p>{ask === "changes" ? "Say what to change. The agent revises and asks you again." : "This stops the run. You can retry the ticket later."}</p>
          <textarea aria-label={ask === "changes" ? "What to change" : "Why (optional)"} rows={4} maxLength={2000} value={comment} onChange={(event) => setComment(event.target.value)} placeholder={ask === "changes" ? "What to change" : "Why (optional)"} />
          <div className="buttons">
            {ask === "changes" ? (
              <button type="button" className="primary" disabled={busy || !comment.trim()} onClick={() => send({ approved: false, revise: true, comment: comment.trim() })}>Send feedback</button>
            ) : (
              <button type="button" className="danger" disabled={busy} onClick={() => send({ approved: false, comment: comment.trim() || undefined })}>Reject the run</button>
            )}
            <button type="button" disabled={busy} onClick={() => open(null)}>Back</button>
          </div>
        </>
      )}
    </div>
  );
};
