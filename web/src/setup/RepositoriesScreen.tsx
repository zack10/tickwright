import { FormEvent, useEffect, useState } from "react";
import { send, useRead } from "../shared/api";
import { People, Person } from "./People";
import { LIMITS, Repository, readLimit, shownLimit, stateOf } from "./repositories";

/** What would be approved, in full: these commands run in every later run of the repository. */
const Proposal = ({ environment }: { environment: NonNullable<Repository["environment"]> }) => (
  <dl>
    <div><dt>Image</dt><dd>{environment.image ?? "the default image"}</dd></div>
    <div><dt>Setup</dt><dd><pre>{environment.setup.join("\n") || "none"}</pre></dd></div>
    {Object.entries(environment.checks).map(([check, command]) => (
      <div key={check}><dt>Check “{check}”</dt><dd><pre>{command.join(" ")}</pre></dd></div>
    ))}
    {Object.entries(environment.env).map(([name, value]) => (
      <div key={name}><dt>Variable</dt><dd><pre>{name}={value}</pre></dd></div>
    ))}
    <div><dt>Dependency files the agent may not change</dt><dd>{environment.dependencyFiles?.join(", ") || "none named"}</dd></div>
    <div><dt>Why</dt><dd>{environment.rationale}</dd></div>
  </dl>
);

const names = (text: string) => text.split(",").map((name) => name.trim()).filter(Boolean);

/** Who is listed now; with no reviewer, nothing on the pull request reaches the agent (feedbackIntake.ts). */
const Feedback = ({ repository }: { repository: Repository }) => (
  <dl>
    <div><dt>Can ask for changes on its pull requests</dt><dd>{repository.reviewers.map((name) => `@${name}`).join(", ") || "No one: comments, bot findings and failed checks on its pull requests are not read"}</dd></div>
    {repository.reviewers.length > 0 && <div><dt>Review bots whose findings are answered</dt><dd>{repository.reviewBots.join(", ") || "none"}</dd></div>}
  </dl>
);

const FeedbackForm = ({ repository, onSaved, onCancel }: { repository: Repository; onSaved: () => void; onCancel: () => void }) => {
  const [people, setPeople] = useState<Person[] | null>();
  const [reviewers, setReviewers] = useState(repository.reviewers);
  const [typed, setTyped] = useState(repository.reviewers.join(", "));
  const [bots, setBots] = useState(repository.reviewBots.join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    send<{ people?: Person[] }>("/api/setup/repositories/people", { repositoryId: repository.id }).then(
      (found) => setPeople(found.people ?? null),
      () => setPeople(null),
    );
  }, [repository.id]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await send("/api/setup/repositories/reviewers", { repositoryId: repository.id, reviewers: people ? reviewers : names(typed), reviewBots: names(bots) });
      onSaved();
    } catch (failure) {
      setError((failure as Error).message);
      setBusy(false);
    }
  };

  return (
    <form className="saved" onSubmit={save}>
      <div className="field">
        <strong>Who can ask for changes on its pull requests (optional)</strong>
        {people === undefined ? (
          <p className="muted">Reading who has access…</p>
        ) : people ? (
          <People people={people} chosen={reviewers} onChange={setReviewers} label="Search reviewers" />
        ) : (
          <input type="text" aria-label="Who can ask for changes on its pull requests" placeholder="User names, separated by commas" value={typed} onChange={(event) => setTyped(event.target.value)} />
        )}
        <p className="muted">Their reviews and comments on the agent's pull request start a new round of changes. Anyone else is told once, on the pull request, that their comments are not read. With no one here, nothing on the pull request is read.</p>
      </div>
      <div className="field">
        <strong>Review bots whose findings are answered (optional)</strong>
        <input type="text" aria-label="Review bots" placeholder="Bot names, separated by commas" value={bots} onChange={(event) => setBots(event.target.value)} />
        <p className="muted">Their names as GitHub shows them, such as devin-ai-integration[bot]. Read only while at least one person is listed above.</p>
      </div>
      {error && <p role="alert" className="notice danger">{error}</p>}
      <div className="choices">
        <button type="submit" className="action primary" disabled={busy || people === undefined}>Save</button>
        <button type="button" className="action" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
};

const Limits = ({ repository }: { repository: Repository }) => (
  <dl>
    {LIMITS.map((kind) => {
      const { own, standard } = repository.limits[kind.name];
      return (
        <div key={kind.name}>
          <dt>{kind.label}</dt>
          <dd>{shownLimit(kind, own ?? standard)} {kind.unit}</dd>
          <span className={own === null ? "chip" : "chip accent"}>{own === null ? "default" : "set here"}</span>
        </div>
      );
    })}
  </dl>
);

const LimitsForm = ({ repository, onSaved, onCancel }: { repository: Repository; onSaved: () => void; onCancel: () => void }) => {
  const [texts, setTexts] = useState<Record<string, string>>(() =>
    Object.fromEntries(LIMITS.map((kind) => {
      const { own } = repository.limits[kind.name];
      return [kind.name, own === null ? "" : shownLimit(kind, own)];
    })),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fields = LIMITS.map((kind) => ({ kind, limit: repository.limits[kind.name], text: texts[kind.name], ...readLimit(kind, repository.limits[kind.name], texts[kind.name]) }));
  const set = (name: string, text: string) => setTexts((current) => ({ ...current, [name]: text }));

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      // An empty field is undefined, so it is not sent and goes back to the default.
      await send("/api/setup/repositories/limits", { repositoryId: repository.id, ...Object.fromEntries(fields.map(({ kind, value }) => [kind.name, value])) });
      onSaved();
    } catch (failure) {
      setError((failure as Error).message);
      setBusy(false);
    }
  };

  return (
    <form className="saved" aria-label={`Run limits of ${repository.name}`} onSubmit={save}>
      <strong>Run limits</strong>
      <div className="limitfields">
        {fields.map(({ kind, limit, text, error: wrong }) => {
          const id = `limit-${repository.id}-${kind.name}`;
          return (
            <div key={kind.name} className="field">
              <label htmlFor={id}>{kind.field}</label>
              <input id={id} type="text" inputMode={kind.tenths ? "decimal" : "numeric"} autoComplete="off" placeholder={shownLimit(kind, limit.standard)} aria-invalid={!!wrong} aria-describedby={`${id}-help`} value={text} onChange={(event) => set(kind.name, event.target.value)} />
              <p id={`${id}-help`} className={wrong ? "wrong" : "muted"}>{wrong ?? `${text.trim() ? "From" : "Uses the default. You can set"} ${shownLimit(kind, limit.min)} to ${shownLimit(kind, limit.max)}.`}</p>
              {text !== "" && <button type="button" className="textlink" onClick={() => { set(kind.name, ""); document.getElementById(id)?.focus(); }}>Use the default ({shownLimit(kind, limit.standard)})</button>}
            </div>
          );
        })}
      </div>
      <p className="muted">New limits apply to runs that start after you save them. The changed files limit also counts for a run already making its change.</p>
      {error && <p role="alert" className="notice danger">{error}</p>}
      <div className="choices">
        <button type="submit" className="action primary" disabled={busy || fields.some((field) => field.error)}>Save</button>
        <button type="button" className="action" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
};

export const RepositoriesScreen = () => {
  const [version, setVersion] = useState(0);
  const [open, setOpen] = useState("");
  const [editing, setEditing] = useState("");
  const [limiting, setLimiting] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const read = useRead<Repository[]>("/api/setup/repositories", null, version);

  const approve = async (repository: Repository) => {
    setBusy(true);
    setError("");
    try {
      await send(`/api/repositories/${repository.id}/environment/approve`, { proposalHash: repository.environment!.hash });
      setOpen("");
    } catch (failure) {
      setError((failure as Error).message);
    }
    setBusy(false);
    setVersion((current) => current + 1);
  };

  return (
    <main className="narrow">
      <h1>Repositories</h1>
      <p><a href="#/setup/github">Connect a repository</a></p>
      {(error || read.error) && <p role="alert" className="notice danger">{error || read.error}</p>}
      {!read.data && !read.error && <p className="muted">Reading…</p>}
      {read.data && !read.data.length && <p className="empty">No repository is connected yet.</p>}
      {read.data?.map((repository) => {
        const state = stateOf(repository);
        return (
          <section key={repository.id} className="card form repository">
            <div className="choices">
              <h2>{repository.name}</h2>
              <span className={`chip ${state.tone}`}>{state.text}</span>
              {repository.project !== "default" && <span className="chip">project {repository.project}</span>}
            </div>
            <div className="saved">
              {repository.sources.map((source, index) => (
                <div key={index}>
                  <strong>{source.name}</strong>
                  <p className="muted">
                    {source.details.map((detail) => `${detail.label}: ${detail.value}`).join(" · ")}
                    {source.checkedAt && ` · checked ${new Date(source.checkedAt).toLocaleString()}`}
                  </p>
                  {source.error && <p className="notice danger">{source.error}</p>}
                </div>
              ))}
              <a href={`#/repositories/${repository.id}/tickets`}>{repository.sources.length ? "Ticket settings" : "Choose a ticket source"}</a>
            </div>
            {editing === repository.id ? (
              <FeedbackForm repository={repository} onCancel={() => setEditing("")} onSaved={() => { setEditing(""); setVersion((current) => current + 1); }} />
            ) : (
              <div className="saved">
                <strong>Pull request feedback</strong>
                <Feedback repository={repository} />
                <button type="button" className="action" onClick={() => setEditing(repository.id)}>Change who is listed</button>
              </div>
            )}
            {limiting === repository.id ? (
              <LimitsForm repository={repository} onCancel={() => setLimiting("")} onSaved={() => { setLimiting(""); setVersion((current) => current + 1); }} />
            ) : (
              <div className="saved">
                <strong>Run limits</strong>
                <Limits repository={repository} />
                <button type="button" className="action" onClick={() => setLimiting(repository.id)}>Change limits</button>
              </div>
            )}
            {repository.environment &&
              (open === repository.id ? (
                <div className="saved">
                  <Proposal environment={repository.environment} />
                  <a href={`#/runs/${repository.environment.runId}`}>See the run that proposed it</a>
                  <div className="choices">
                    <button type="button" className="action primary" disabled={busy} onClick={() => approve(repository)}>Approve environment</button>
                    <button type="button" className="action" onClick={() => setOpen("")}>Not now</button>
                  </div>
                </div>
              ) : (
                <button type="button" className="action" onClick={() => setOpen(repository.id)}>Review setup and checks</button>
              ))}
          </section>
        );
      })}
    </main>
  );
};
