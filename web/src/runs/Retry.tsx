import { useState } from "react";
import { retryRun } from "../shared/api";

/** Plans the ticket of a failed or blocked run again: the same as an approver's /retry on the ticket. */
export const Retry = ({ id }: { id: string }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      window.location.hash = `#/runs/${(await retryRun(id)).id}`;
    } catch (failed) {
      setError((failed as Error).message);
      setBusy(false);
    }
  };

  return (
    <section className="decision" aria-label="Try again">
      <h2>Try again</h2>
      <p className="sub">Starts over with a new plan from the same ticket. You approve the plan before any code is written.</p>
      {error && <p role="alert" className="notice danger">{error}</p>}
      <button type="button" className="submit primary" disabled={busy} onClick={start}>
        {busy ? "Starting…" : "Retry the ticket"}
      </button>
    </section>
  );
};
