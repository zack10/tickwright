import { useState } from "react";
import { send, useRead } from "../shared/api";
import { Repository, stateOf } from "./repositories";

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
    <div><dt>Why</dt><dd>{environment.rationale}</dd></div>
  </dl>
);

export const RepositoriesScreen = () => {
  const [version, setVersion] = useState(0);
  const [open, setOpen] = useState("");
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
              <a href={`#/setup/tickets/${repository.id}`}>{repository.sources.length ? "Ticket settings" : "Choose a ticket source"}</a>
            </div>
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
