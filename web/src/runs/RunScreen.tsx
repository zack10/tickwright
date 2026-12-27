import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { useRead } from "../shared/api";
import { Decision } from "./Decision";
import { DiffView } from "./DiffView";
import { Icon } from "../shared/Icon";
import { PlanView } from "./PlanView";
import { Questions } from "./Questions";
import { Retry } from "./Retry";
import { StepView } from "./StepView";
import { ago, Answer, buildSteps, byTicket, canRetry, hasEnded, LineNote, MAX_ATTEMPTS, outcomeInfo, parseDiff, pendingApproval, planParts, planRequests, pullRequestUrl, repositoryOf, Run, RunRow, runStatus, statusInfo, summaryMark, summaryOpen, titleOf, ToolCall, verdictOf } from "./model";

// Everything shown here comes from tickets and repositories nobody here controls: React renders it as text only.

// Step ids are sequence numbers or "work-…" and "review-…", so this cannot be one.
const CHANGES = "changes";
const PLAN = "the-plan";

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

/** Whether a side is open, kept in this browser for the next visit. */
const useKept = (key: string) => {
  const [open, setOpen] = useState(() => localStorage.getItem(key) !== "closed");
  const keep = (next: boolean) => {
    setOpen(next);
    localStorage.setItem(key, next ? "open" : "closed");
  };
  return [open, keep] as const;
};

const NARROW = window.matchMedia("(max-width: 999px)");
const watchNarrow = (changed: () => void) => {
  NARROW.addEventListener("change", changed);
  return () => NARROW.removeEventListener("change", changed);
};

/** The top of a side: its name, and the button that collapses it to a strip (on a narrow screen, folds it). */
const SideHead = ({ name, icon, open, onToggle }: { name: string; icon: "panelLeft" | "panelRight"; open: boolean; onToggle: () => void }) => {
  const action = `${open ? "Collapse" : "Open"} ${name.toLowerCase()}`;
  return (
    <div className="sidehead">
      <strong>{name}</strong>
      <button type="button" aria-expanded={open} aria-label={action} title={action} onClick={onToggle}>
        <Icon name={icon} size={18} />
        {/* Shown instead where the sides are stacked: there they fold up and down. */}
        <span className="fold"><Icon name="chevron" size={18} /></span>
      </button>
    </div>
  );
};

/** The run as a workspace: its steps, what is picked, and what a person needs to judge it. Each scrolls on its own. */
export const RunScreen = ({ id }: { id: string }) => {
  const [picked, setPicked] = useState<string | null>(null);
  const [every, setEvery] = useState<number | null>(5_000);
  // One column: the steps are a menu that slides in, opened from a bar that stays on screen.
  const narrow = useSyncExternalStore(watchNarrow, () => NARROW.matches);
  const [stepsKept, setStepsOpen] = useKept("run-steps");
  const stepsOpen = narrow || stepsKept;
  const [summaryKept, setSummaryKept] = useKept("run-summary");
  // The decision the summary was closed on. Not kept: a reload shows what waits again.
  const [closedOn, setClosedOn] = useState<string | null>(null);
  // The name of the step under the pointer or focus while only icons show, and where to draw it.
  const [tip, setTip] = useState<{ text: string; top: number } | null>(null);
  const rail = useRef<HTMLElement>(null);
  const content = useRef<HTMLElement>(null);
  const summary = useRef<HTMLElement>(null);
  // Bumped after a decision, so the run is read again at once.
  const [decided, setDecided] = useState(0);
  // Comments on lines of the plan, kept for the plan version they were written on.
  const [noted, setNoted] = useState<{ hash: string; items: LineNote[] }>({ hash: "", items: [] });
  // Answers to the plan's questions, kept here so they survive reading another step, for the plan version they were given on.
  const [answered, setAnswered] = useState<{ hash: string; items: Answer[] }>({ hash: "", items: [] });
  // Bumped to open the questions again on the first one without an answer.
  const [asked, setAsked] = useState(0);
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
  const pendingPlan = pending?.type === "plan" ? run.plans.find((plan) => plan.snapshotHash === pending.snapshotHash) : undefined;
  const questions = pendingPlan ? planParts(pendingPlan).decisions : [];
  const answers = questions.map((_, index) => (answered.hash === pending?.snapshotHash ? (answered.items[index] ?? null) : null));
  const setAnswer = (index: number, answer: Answer) => pending && setAnswered({ hash: pending.snapshotHash, items: answers.map((current, at) => (at === index ? answer : current)) });
  const waitingFor = status.group === "waiting" ? (pending?.snapshotHash ?? run.status) : null;
  const showSummary = summaryOpen(waitingFor, closedOn, summaryKept);
  const toggleSummary = () => (waitingFor ? setClosedOn(showSummary ? waitingFor : null) : setSummaryKept(!showSummary));
  const mark = summaryMark(status, verdict.checks);
  // Collapsed, a step is only an icon: its name goes to screen readers, and beside it on hover or focus.
  const named = (text: string) => {
    if (stepsOpen) return {};
    const show = (event: { currentTarget: HTMLElement }) => setTip({ text, top: event.currentTarget.getBoundingClientRect().top });
    const hide = () => setTip(null);
    return { "aria-label": text, onMouseEnter: show, onFocus: show, onMouseLeave: hide, onBlur: hide };
  };
  const pick = (choice: string) => {
    // Drawn before scrolling: the step being left may be too short to scroll far enough.
    flushSync(() => setPicked(choice));
    if (!narrow) return;
    rail.current?.hidePopover?.();
    content.current?.scrollIntoView();
  };
  const goToSummary = () => {
    rail.current?.hidePopover?.();
    if (!showSummary) flushSync(toggleSummary);
    summary.current?.scrollIntoView();
  };
  // Everything the menu lists, in its order, for the arrows beside it.
  const places = [
    ...(run.plans.length > 0 ? [{ id: PLAN, name: "Plan", group: "Overview" }] : []),
    ...(files.length > 0 ? [{ id: CHANGES, name: "Changes", group: "Overview" }] : []),
    ...groups.flatMap((group) => group.steps.map((step) => ({ id: step.id, name: step.label, group: group.name }))),
  ];
  const shown = showPlan ? PLAN : showChanges ? CHANGES : current?.id;
  const at = places.findIndex((place) => place.id === shown);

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

      {narrow && (
        <div className="stepbar">
          <button type="button" className="open" popoverTarget="run-steps">
            <Icon name="list" size={18} />
            Steps
          </button>
          <div className="where">
            <strong>{places[at]?.name ?? "Nothing yet"}</strong>
            {places[at] && <span className="sub">{places[at].group} · {at + 1} of {places.length}</span>}
          </div>
          <button type="button" className="back" aria-label="Previous step" disabled={at <= 0} onClick={() => pick(places[at - 1].id)}>
            <Icon name="chevron" size={20} />
          </button>
          <button type="button" aria-label="Next step" disabled={at < 0 || at === places.length - 1} onClick={() => pick(places[at + 1].id)}>
            <Icon name="chevron" size={20} />
          </button>
        </div>
      )}

      <div className={`workspace${stepsOpen ? "" : " nosteps"}${showSummary ? "" : " nosummary"}${questions.length ? " asking" : ""}`}>
        <nav
          ref={rail}
          id="run-steps"
          aria-label="Run"
          className="pane rail"
          popover={narrow ? "auto" : undefined}
          onToggle={(event) => event.newState === "open" && event.currentTarget.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" })}
          onScroll={() => tip && setTip(null)}
        >
          {narrow ? (
            <>
              <div className="sidehead">
                <strong>Steps</strong>
                <button type="button" aria-label="Close steps" popoverTarget="run-steps" popoverTargetAction="hide">
                  <Icon name="cross" size={20} />
                </button>
              </div>
              <button type="button" onClick={goToSummary}>
                <span className="mark strip"><Icon name="flag" /></span>
                <span className="name">Summary</span>
                <span className="sub">{mark.label}</span>
              </button>
            </>
          ) : (
            <SideHead name="Steps" icon="panelLeft" open={stepsOpen} onToggle={() => { setTip(null); setStepsOpen(!stepsOpen); }} />
          )}
          {tip && !stepsOpen && <span aria-hidden="true" className="railtip" style={{ top: tip.top }}>{tip.text}</span>}
          {(files.length > 0 || run.plans.length > 0) && (
            <>
              <h2 className="label">Overview</h2>
              {run.plans.length > 0 && (
                <button type="button" aria-pressed={showPlan} onClick={() => pick(PLAN)} {...named("Plan")}>
                  <span className="mark strip"><Icon name="file" /></span>
                  <span className="name">Plan</span>
                  <span className="sub">v{newestPlan}</span>
                </button>
              )}
              {files.length > 0 && (
                <button type="button" aria-pressed={showChanges} onClick={() => pick(CHANGES)} {...named(`Changes, ${fileCount}`)}>
                  <span className="mark strip"><Icon name="edit" /></span>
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
                <button key={step.id} type="button" aria-pressed={step.id === current?.id} onClick={() => pick(step.id)} {...named(`${group.name}: ${step.label}${step.status ? `, ${step.status}` : ""}`)}>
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
          <div key={shown} className="scroller">
            {showPlan && questions.length > 0 && <Questions key={`${pending?.snapshotHash}-${asked}`} id={id} questions={questions} answers={answers} onAnswer={setAnswer} onDone={() => summary.current?.scrollIntoView({ behavior: "smooth" })} />}
            {showPlan && <PlanView plans={run.plans} taskType={run.taskType} canComment={pending?.type === "plan"} asking={questions.length > 0} notes={queued} onNote={addNote} />}
            {showChanges && <DiffView files={files} truncated={diff?.truncated ?? false} />}
            {current && (
              <StepView step={current} read={calls !== undefined} />
            )}
          </div>
        </section>

        <aside ref={summary} aria-label="Summary" className={`pane summary${status.group === "waiting" || status.group === "blocked" ? " urgent" : ""}`}>
          <SideHead name="Summary" icon="panelRight" open={showSummary} onToggle={toggleSummary} />
          {!showSummary && (
            <button type="button" className={`stripmark chip ${mark.tone}`} title="Open summary" onClick={toggleSummary}>
              <Icon name={mark.tone === "ok" ? "check" : mark.tone === "danger" ? "cross" : mark.tone === "warn" ? "clock" : "dot"} size={18} />
              <span>{mark.label}</span>
            </button>
          )}
          {/* Hidden, not removed: a comment being written must survive a collapse. */}
          <div hidden={!showSummary}>
          {/* Above the decision: below its form, a change could be approved without this being seen. */}
          {verdict.unmet.length > 0 && (
            <div className="notice warn">
              <strong>This does not meet everything the ticket asks</strong>
              <ul>
                {verdict.unmet.map((gap, index) => (
                  <li key={index}>{gap}</li>
                ))}
              </ul>
            </div>
          )}
          {verdict.unfinished && (
            <div className="notice warn">
              <strong>The reviewer objected, and the run could not go on</strong>
              <p>{verdict.unfinished}</p>
              <ul>
                {verdict.objections.map((objection, index) => (
                  <li key={index}>{objection}</li>
                ))}
              </ul>
            </div>
          )}
          {status.group === "waiting" &&
            (pending ? (
              // Keyed by the approval, so a new plan or change starts with a fresh form.
              <Decision key={pending.snapshotHash} id={id} pending={pending} questions={questions} answers={answers} onAsk={() => { setAsked(asked + 1); pick(PLAN); }} publishing={publishing} notes={queued} onRemoveNote={removeNote} onSent={() => { setNoted({ hash: "", items: [] }); setDecided((count) => count + 1); }} />
            ) : (
              <div className="notice warn">
                <strong>Waiting for you</strong>
                <br />
                Answer on the ticket with /approve or /reject.
              </div>
            ))}
          <Notes title="Check before approving" items={verdict.notes} />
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
          {canRetry(run, ofTicket ?? []) && <Retry id={id} />}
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
          <Notes title="Reviewer objected" items={verdict.unfinished ? [] : verdict.objections} />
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
          </div>
        </aside>
      </div>
    </main>
  );
};
