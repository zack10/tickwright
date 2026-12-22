import { useMemo, useRef, useState } from "react";
import { useRead } from "../shared/api";
import { Decision } from "./Decision";
import { DiffView } from "./DiffView";
import { Icon } from "../shared/Icon";
import { PlanView } from "./PlanView";
import { ago, buildSteps, byTicket, callOutcome, callSummary, hasEnded, LineNote, MAX_ATTEMPTS, outcomeInfo, parseDiff, pendingApproval, planRequests, pullRequestUrl, repositoryOf, Run, RunRow, runStatus, statusInfo, titleOf, ToolCall, verdictOf } from "./model";

// Everything shown here comes from tickets and repositories nobody here controls: React renders it as text only.

// Step ids are sequence numbers or "work-…" and "review-…", so this cannot be one.
const CHANGES = "changes";
const PLAN = "the-plan";

const Call = ({ call, number }: { call: ToolCall; number: number }) => {
  const [open, setOpen] = useState(false);
  const outcome = callOutcome(call);
  return (
    <div className="call">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="n">{number}</span>
        <span className="mono strong">{call.name}</span>
        <span className="mono arg">{callSummary(call)}</span>
        {outcome && <span className={`chip ${outcome.tone}`}>{outcome.label}</span>}
        <span className="caret">{open ? "Hide" : "Show"}</span>
      </button>
      {open && (
        <div className="body">
          <p className="sub">Asked</p>
          <pre>{JSON.stringify(call.input, null, 2)}</pre>
          <p className="sub">Came back{call.truncated ? " (the stored output is cut)" : ""}</p>
          <pre>{call.output ?? "Nothing yet."}</pre>
        </div>
      )}
    </div>
  );
};

const Notes = ({ title, items }: { title: string; items: string[] }) =>
  items.length ? (
    <>
      <h2 className="label">{title}</h2>
      <ul>
        {items.map((item, index) => (
          <li key={index}>{item}</li>
        ))}
      </ul>
    </>
  ) : null;

/** The run as a workspace: its steps, what is picked, and what a person needs to judge it. Each scrolls on its own. */
export const RunScreen = ({ id }: { id: string }) => {
  const [picked, setPicked] = useState<string | null>(null);
  const [every, setEvery] = useState<number | null>(5_000);
  const content = useRef<HTMLElement>(null);
  // Bumped after a decision, so the run is read again at once.
  const [decided, setDecided] = useState(0);
  // Comments on lines of the plan, kept for the plan version they were written on.
  const [noted, setNoted] = useState<{ hash: string; items: LineNote[] }>({ hash: "", items: [] });
  const { data: run, error } = useRead<Run>(`/api/executions/${id}`, every, decided);
  // A done run's pull request is still to be merged or closed, which the server records minutes later.
  const wanted = !run || !hasEnded(run.status) ? 5_000 : run.status === "COMPLETED" && !run.outcome && pullRequestUrl(run) ? 60_000 : null;
  if (wanted !== every) setEvery(wanted);
  // Read slowly even when this run is over: a later round of the ticket may start.
  const { data: ofTicket } = useRead<RunRow[]>(run ? `/api/executions?workItemId=${run.workItemId}` : null, 60_000, run?.status);
  // Calls and the diff are read again only when the run records something new.
  const events = run?.events.length ?? 0;
  const { data: calls } = useRead<ToolCall[]>(run ? `/api/executions/${id}/tool-calls` : null, null, events);
  const hasDiff = run?.artifacts.some((artifact) => artifact.type === "DIFF");
  const { data: diff } = useRead<{ diff: string | null; truncated: boolean }>(hasDiff ? `/api/executions/${id}/diff` : null, null, events);

  // Parsed once per diff, so a live run's polls do not colour it all again.
  const files = useMemo(() => (diff?.diff ? parseDiff(diff.diff) : []), [diff?.diff]);

  if (!run)
    return (
      <main className="wide">
        <p className={error ? "notice danger" : "muted"}>{error ?? "Reading…"}</p>
      </main>
    );

  const status = runStatus(run);
  const groups = buildSteps(run, calls ?? []);
  const steps = groups.flatMap((group) => group.steps);
  // Open on what a person came to read: the change once it is theirs to read, else the last failure, else what the agent did.
  const showPlan = run.plans.length > 0 && (picked === PLAN || (!picked && run.status === "AWAITING_PLAN_APPROVAL"));
  const showChanges = !showPlan && files.length > 0 && (picked === CHANGES || (!picked && (status.group === "waiting" || status.group === "done" || status.group === "canceled")));
  const current = showChanges || showPlan
    ? undefined
    : (steps.find((step) => step.id === picked) ??
      [...steps].reverse().find((step) => step.status === "Failed" || step.status === "Declined") ??
      [...steps].reverse().find((step) => step.label === "Agent works") ??
      steps[steps.length - 1]);
  const added = files.reduce((total, file) => total + file.added, 0);
  const removed = files.reduce((total, file) => total + file.removed, 0);
  const fileCount = `${files.length} ${files.length === 1 ? "file" : "files"}`;
  const verdict = verdictOf(run.events);
  const attempt = [...groups].reverse().find((group) => group.attempt)?.attempt;
  const modelCalls = run.usage.reduce((total, row) => total + row.calls, 0);
  const models = [...new Set(run.usage.map((row) => row.model))];
  const tokens = run.usage.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0);
  const pullRequest = pullRequestUrl(run);
  const pending = pendingApproval(run);
  const publishing = run.parentExecutionId
    ? `Adds a commit with ${fileCount} to the open pull request on ${repositoryOf(run)}.`
    : `Opens a draft pull request on ${repositoryOf(run)} with ${fileCount}.`;
  const became = run.outcome && outcomeInfo(run.outcome);
  const queued = pending?.type === "plan" && noted.hash === pending.snapshotHash ? noted.items : [];
  const addNote = (part: string, line: string, text: string) => pending && setNoted({ hash: pending.snapshotHash, items: [...queued, { part, line, text }] });
  const removeNote = (index: number) => pending && setNoted({ hash: pending.snapshotHash, items: queued.filter((_, at) => at !== index) });
  const requests = planRequests(run);
  const newestPlan = Math.max(0, ...run.plans.map((plan) => plan.version));
  const pick = (choice: string) => {
    setPicked(choice);
    // On a narrow screen the content is below the list, so a tap would look like it did nothing.
    if (window.matchMedia("(max-width: 999px)").matches) content.current?.scrollIntoView({ behavior: "smooth" });
  };

  return (
    <main className="run">
      <div className="runbar">
        <span className="crumbs">
          <a href="#/">Runs</a> / {repositoryOf(run)}
        </span>
        <h1>{titleOf(run)}</h1>
        <span className={`chip ${status.tone}`}>{status.label}</span>
      </div>
      {error && <p role="alert" className="notice danger">Not up to date: {error}</p>}

      <div className="workspace">
        <nav aria-label="Run" className="pane rail">
          {(files.length > 0 || run.plans.length > 0) && (
            <>
              <h2 className="label">Overview</h2>
              {run.plans.length > 0 && (
                <button type="button" aria-pressed={showPlan} onClick={() => pick(PLAN)}>
                  <span className="name">Plan</span>
                  <span className="sub">v{newestPlan}</span>
                </button>
              )}
              {files.length > 0 && (
                <button type="button" aria-pressed={showChanges} onClick={() => pick(CHANGES)}>
                  <span className="name">Changes</span>
                  <span className="sub">{fileCount}</span>
                </button>
              )}
            </>
          )}
          {groups.map((group) => (
            <div key={group.id}>
              <h2 className="label">{group.name}</h2>
              {group.steps.map((step) => (
                <button key={step.id} type="button" aria-pressed={step.id === current?.id} onClick={() => pick(step.id)}>
                  <span aria-hidden="true" className={`mark ${step.tone}`}>
                    <Icon name={step.tone === "danger" ? "cross" : step.tone === "accent" ? "dot" : "check"} width={2.8} />
                  </span>
                  <span className="name">{step.label}</span>
                  <span className="sub">{step.status}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>

        <section ref={content} aria-label="Detail" className="pane content">
          <div className="contentbar">
            <h2>{showPlan ? "Plan" : showChanges ? "Changes" : (current?.label ?? "Nothing has happened yet")}</h2>
            <span className="muted">{showPlan ? `${run.plans.length} ${run.plans.length === 1 ? "version" : "versions"}` : showChanges ? `${fileCount} · +${added} −${removed}` : current && new Date(current.at).toLocaleString()}</span>
          </div>
          {/* Keyed, so picking something else starts at its top. */}
          <div key={showPlan ? PLAN : showChanges ? CHANGES : current?.id} className="scroller">
            {showPlan && <PlanView plans={run.plans} taskType={run.taskType} canComment={pending?.type === "plan"} notes={queued} onNote={addNote} />}
            {showChanges && <DiffView files={files} truncated={diff?.truncated ?? false} />}
            {current && (
              <div className="step">
                {current.facts.map((fact) => (
                  <div key={fact.name}>
                    <p className="sub">{fact.name}</p>
                    <pre className="wrap">{fact.value}</pre>
                  </div>
                ))}
                {current.calls?.map((call, index) => <Call key={call.id} call={call} number={index + 1} />)}
                {current.calls && !current.calls.length && <p className="muted">{calls ? "No tool call yet." : "Reading the tool calls…"}</p>}
              </div>
            )}
          </div>
        </section>

        <aside aria-label="Summary" className={`pane summary${status.group === "waiting" || status.group === "blocked" ? " urgent" : ""}`}>
          {status.group === "waiting" &&
            (pending ? (
              // Keyed by the approval, so a new plan or change starts with a fresh form.
              <Decision key={pending.snapshotHash} id={id} pending={pending} publishing={publishing} notes={queued} onRemoveNote={removeNote} onSent={() => { setNoted({ hash: "", items: [] }); setDecided((count) => count + 1); }} />
            ) : (
              <div className="notice warn">
                <strong>Waiting for you</strong>
                <br />
                Answer on the ticket with /approve or /reject.
              </div>
            ))}
          {requests.length > 0 && (
            <>
              <h2 className="label">Your earlier requests</h2>
              <ul className="requests">
                {requests.map((request, index) => (
                  <li key={index}>
                    <span className="sub">On plan v{request.version ?? "?"}</span>
                    {request.comment}
                  </li>
                ))}
              </ul>
            </>
          )}
          {run.lastError && (
            <div className="notice danger" role="status">
              <strong>Why it stopped</strong>
              <pre>{run.lastError}</pre>
            </div>
          )}
          {(pullRequest || became) && (
            <p className="check">
              {pullRequest ? (
                <a href={pullRequest} target="_blank" rel="noreferrer">
                  Open the pull request
                </a>
              ) : (
                <span>Pull request</span>
              )}
              {became && <span className={`chip ${became.tone}`}>{became.label}</span>}
            </p>
          )}
          {verdict.checks.length > 0 && (
            <>
              <h2 className="label">Checks</h2>
              {verdict.checks.map((check) => (
                <p key={check.name} className="check">
                  <span>{check.name}</span>
                  <span className={`chip ${check.passed ? "ok" : "danger"}`}>{check.passed ? "Passed" : "Failed"}</span>
                </p>
              ))}
            </>
          )}
          {verdict.summary && (
            <>
              <h2 className="label">Reviewer</h2>
              <p>{verdict.summary}</p>
            </>
          )}
          <Notes title="Reviewer objected" items={verdict.objections} />
          <Notes title="Reviewer suggests" items={verdict.suggestions} />
          {ofTicket && ofTicket.length > 1 && (
            <>
              <h2 className="label">Runs of this ticket</h2>
              {byTicket(ofTicket)[0].runs.map((other) => {
                const info = statusInfo(other.status);
                return (
                  <p key={other.id} className="check">
                    <a href={`#/runs/${other.id}`} aria-current={other.id === id ? "page" : undefined}>
                      {other.parentExecutionId ? "Follow-up round" : "Run from the ticket"} · {ago(other.createdAt)}
                    </a>
                    <span className={`chip ${info.tone}`}>{info.label}</span>
                  </p>
                );
              })}
            </>
          )}
          <h2 className="label">Run</h2>
          <p className="muted">
            Started {ago(run.createdAt)} ago
            <br />
            {attempt && (
              <>
                Attempt {attempt} of {MAX_ATTEMPTS}
                <br />
              </>
            )}
            {modelCalls} model {modelCalls === 1 ? "call" : "calls"}
            <br />
            {models.map((model) => (
              <span key={model} className="chip accent">
                {model}
              </span>
            ))}
            <br />
            {tokens.toLocaleString("en")} tokens
          </p>
        </aside>
      </div>
    </main>
  );
};
