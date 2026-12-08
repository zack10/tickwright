import { useState } from "react";
import { useRead } from "./api";
import { DiffView } from "./DiffView";
import { Icon } from "./Icon";
import { ago, buildSteps, callOutcome, callSummary, hasEnded, pullRequestUrl, repositoryOf, Run, statusInfo, titleOf, ToolCall } from "./model";

// Everything shown here comes from tickets and repositories nobody here controls: React renders it as text only.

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

export const RunScreen = ({ id }: { id: string }) => {
  const [picked, setPicked] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const { data: run, error } = useRead<Run>(`/api/executions/${id}`, ended ? null : 5_000);
  if (run && hasEnded(run.status) !== ended) setEnded(hasEnded(run.status));
  // Calls and the diff are read again only when the run records something new.
  const events = run?.events.length ?? 0;
  const { data: calls } = useRead<ToolCall[]>(run ? `/api/executions/${id}/tool-calls` : null, null, events);
  const hasDiff = run?.artifacts.some((artifact) => artifact.type === "DIFF");
  const { data: diff } = useRead<{ diff: string | null; truncated: boolean }>(hasDiff ? `/api/executions/${id}/diff` : null, null, events);

  if (!run)
    return (
      <main className="wide">
        <p className={error ? "notice danger" : "muted"}>{error ?? "Reading…"}</p>
      </main>
    );

  const status = statusInfo(run.status);
  const groups = buildSteps(run, calls ?? []);
  const steps = groups.flatMap((group) => group.steps);
  // Open on what a person came to read: the last failure, else what the agent did.
  const current =
    steps.find((step) => step.id === picked) ??
    [...steps].reverse().find((step) => step.status === "Failed" || step.status === "Declined") ??
    [...steps].reverse().find((step) => step.label === "Agent works") ??
    steps[steps.length - 1];
  const attempt = [...groups].reverse().find((group) => group.attempt)?.attempt;
  const modelCalls = run.usage.reduce((total, row) => total + row.calls, 0);
  const tokens = run.usage.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0);
  const pullRequest = pullRequestUrl(run);

  return (
    <main className="wide">
      <div className="crumbs">
        <a href="#/">Runs</a> / {repositoryOf(run)}
      </div>
      <h1>{titleOf(run)}</h1>
      <div className="facts">
        <span className={`chip ${status.tone}`}>{status.label}</span>
        <span>Started {ago(run.createdAt)} ago</span>
        {attempt && <span>Attempt {attempt} of 3</span>}
        <span>{modelCalls} model {modelCalls === 1 ? "call" : "calls"}</span>
        <span>{tokens.toLocaleString("en")} tokens</span>
        {pullRequest && (
          <a href={pullRequest} target="_blank" rel="noreferrer">
            Open the pull request
          </a>
        )}
      </div>
      {error && <p role="alert" className="notice danger">Not up to date: {error}</p>}
      {run.lastError && (
        <div className="notice danger" role="status">
          <strong>Why it stopped</strong>
          <pre>{run.lastError}</pre>
        </div>
      )}
      {status.group === "waiting" && <p className="notice warn">Waiting for you. Answer on the ticket with /approve or /reject.</p>}

      <div className="columns">
        <section aria-label="Steps" className="card steps">
          {groups.map((group) => (
            <div key={group.id}>
              <h2 className="label">{group.name}</h2>
              {group.steps.map((step) => (
                <button key={step.id} type="button" aria-pressed={step.id === current?.id} onClick={() => setPicked(step.id)}>
                  <span aria-hidden="true" className={`mark ${step.tone}`}>
                    <Icon name={step.tone === "danger" ? "cross" : step.tone === "accent" ? "dot" : "check"} width={2.8} />
                  </span>
                  <span className="name">{step.label}</span>
                  <span className="sub">{step.status}</span>
                </button>
              ))}
            </div>
          ))}
        </section>

        <section aria-label="Step detail" className="card detail">
          {current ? (
            <>
              <h2>{current.label}</h2>
              <p className="muted">{new Date(current.at).toLocaleString()}</p>
              {current.facts.map((fact) => (
                <div key={fact.name} className="fact">
                  <p className="sub">{fact.name}</p>
                  <pre className="wrap">{fact.value}</pre>
                </div>
              ))}
              {current.calls?.map((call, index) => <Call key={call.id} call={call} number={index + 1} />)}
              {current.calls && !current.calls.length && <p className="muted">No tool call yet.</p>}
            </>
          ) : (
            <p className="muted">Nothing has happened yet.</p>
          )}
        </section>
      </div>

      {diff?.diff && <DiffView diff={diff.diff} truncated={diff.truncated} />}
    </main>
  );
};
