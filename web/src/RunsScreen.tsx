import { useState } from "react";
import { useRead } from "./api";
import { Icon } from "./Icon";
import { ago, Group, repositoryOf, RunRow, statusInfo, titleOf } from "./model";

const FILTERS: Array<[Group | "all", string]> = [
  ["all", "All"],
  ["running", "Running"],
  ["waiting", "Waiting for you"],
  ["blocked", "Blocked"],
  ["done", "Done"],
];

export const RunsScreen = () => {
  const [filter, setFilter] = useState<Group | "all">("all");
  // Kept for the tab, so coming back from a run shows the same repository.
  const [repository, setRepository] = useState(() => sessionStorage.getItem("repository") ?? "");
  // Asked of the server: narrowing what was loaded hid a repository whose runs were all older than that.
  const { data, error } = useRead<RunRow[]>(repository ? `/api/executions?repositoryId=${repository}` : "/api/executions", 10_000);
  const { data: repositories } = useRead<Array<{ id: string; owner: string; name: string }>>("/api/repositories", null);

  const runs = data ?? [];
  const shown = runs.filter((run) => filter === "all" || statusInfo(run.status).group === filter);

  return (
    <main className="narrow">
      <h1>Runs</h1>
      <p className="muted">The {repository ? 500 : 100} newest, and any older one waiting for you. This page only reads: approve or reject on the ticket.</p>
      {error && <p role="alert" className="notice danger">{error}</p>}

      <div className="filters" role="group" aria-label="Filter by status">
        {FILTERS.map(([key, label]) => (
          <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {label} · {runs.filter((run) => key === "all" || statusInfo(run.status).group === key).length}
          </button>
        ))}
        <select
          aria-label="Repository"
          value={repository}
          onChange={(event) => {
            sessionStorage.setItem("repository", event.target.value);
            setRepository(event.target.value);
          }}
        >
          <option value="">All repositories</option>
          {[...(repositories ?? [])]
            .sort((a, b) => `${a.owner}/${a.name}`.localeCompare(`${b.owner}/${b.name}`))
            .map((item) => (
              <option key={item.id} value={item.id}>
                {item.owner}/{item.name}
              </option>
            ))}
        </select>
      </div>

      <div className="card list">
        {shown.map((run) => {
          const status = statusInfo(run.status);
          return (
            <a key={run.id} className="row" href={`#/runs/${run.id}`}>
              <span className="what">
                <span className="title">{titleOf(run)}</span>
                <span className="sub">
                  {repositoryOf(run)}
                  {run.parentExecutionId ? " · follow-up round" : ""}
                </span>
              </span>
              <span className="state">
                <span className={`chip ${status.tone}`}>{status.label}</span>
                <span className="when">{ago(run.createdAt)}</span>
                <span className="chevron">
                  <Icon name="chevron" />
                </span>
              </span>
            </a>
          );
        })}
        {!shown.length && <p className="empty">{data ? "No run of this kind." : error ? "Nothing to show." : "Reading…"}</p>}
      </div>
    </main>
  );
};
