import { useState } from "react";
import { useRead } from "../shared/api";
import { paginate } from "../cost/cost";
import { Icon } from "../shared/Icon";
import { Pager, usePageSize } from "../shared/Pager";
import { ago, byTicket, Group, Outcome, outcomeInfo, repositoryOf, RunRow, statusInfo, titleOf } from "./model";

const FILTERS: Array<[Group | "all", string]> = [
  ["all", "All"],
  ["running", "Running"],
  ["waiting", "Waiting for you"],
  ["blocked", "Blocked"],
  ["done", "Done"],
];

const End = ({ run, outcome }: { run: RunRow; outcome?: Outcome | null }) => {
  const status = statusInfo(run.status);
  const became = outcome && outcomeInfo(outcome);
  return (
    <span className="state">
      {became && <span className={`chip ${became.tone}`}>{became.label}</span>}
      <span className={`chip ${status.tone}`}>{status.label}</span>
      <span className="when">{ago(run.createdAt)}</span>
      <span className="chevron">
        <Icon name="chevron" />
      </span>
    </span>
  );
};

/** A ticket's row opens the run that speaks for it; its other runs fold out under it. */
const Ticket = ({ lead, runs, outcome, total }: ReturnType<typeof byTicket>[number]) => {
  const [open, setOpen] = useState(false);
  // Asked of the server when opened: the list's limit may have cut off the older ones.
  const { data } = useRead<RunRow[]>(open ? `/api/executions?workItemId=${lead.workItemId}` : null, 10_000);
  const all = (data && byTicket(data)[0]?.runs) || runs;
  return (
    <div className="ticket">
      <a className="row" href={`#/runs/${lead.id}`}>
        <span className="what">
          <span className="title">{titleOf(lead)}</span>
          <span className="sub">
            {repositoryOf(lead)}
            {lead.parentExecutionId ? " · follow-up round" : ""}
          </span>
        </span>
        <End run={lead} outcome={outcome} />
      </a>
      {total > 1 && (
        <button type="button" className="more" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="fold">
            <Icon name="chevron" />
          </span>
          {total} runs of this ticket
        </button>
      )}
      {open &&
        all.map((run) => (
          <a key={run.id} className="row round" href={`#/runs/${run.id}`}>
            <span className="what">{run.parentExecutionId ? "Follow-up round" : "Run from the ticket"}</span>
            <End run={run} />
          </a>
        ))}
    </div>
  );
};

export const RunsScreen = () => {
  // Filter and page are kept for the tab too: opening a run and coming back must not restart the list.
  const [filter, setFilter] = useState(() => FILTERS.find(([key]) => key === sessionStorage.getItem("runsFilter"))?.[0] ?? "all");
  const [page, setPage] = useState(() => Number(sessionStorage.getItem("runsPage")) || 1);
  const [size, setSize] = usePageSize("runsPageSize");
  const turnTo = (next: number) => {
    sessionStorage.setItem("runsPage", String(next));
    setPage(next);
  };
  // Kept for the tab, so coming back from a run shows the same repository.
  const [repository, setRepository] = useState(() => sessionStorage.getItem("repository") ?? "");
  // Asked of the server: narrowing what was loaded hid a repository whose runs were all older than that.
  const { data, error } = useRead<RunRow[]>(repository ? `/api/executions?repositoryId=${repository}` : "/api/executions", 10_000);
  const { data: repositories } = useRead<Array<{ id: string; owner: string; name: string }>>("/api/repositories", null);

  const tickets = byTicket(data ?? []);
  const of = (key: Group | "all") => tickets.filter(({ lead }) => key === "all" || statusInfo(lead.status).group === key);
  const shown = of(filter);
  const view = paginate(shown, page, size);

  return (
    <main className="narrow">
      <h1>Runs</h1>
      <p className="muted">One row per ticket, from the {repository ? 500 : 100} newest runs and any older one waiting for you. Open a run waiting for you to approve, ask for changes or reject.</p>
      {error && <p role="alert" className="notice danger">{error}</p>}

      <div className="filters" role="group" aria-label="Filter by status">
        {FILTERS.map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={filter === key}
            onClick={() => {
              sessionStorage.setItem("runsFilter", key);
              setFilter(key);
              turnTo(1);
            }}
          >
            {label} · {of(key).length}
          </button>
        ))}
        <select
          aria-label="Repository"
          value={repository}
          onChange={(event) => {
            sessionStorage.setItem("repository", event.target.value);
            setRepository(event.target.value);
            turnTo(1);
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
        {view.rows.map((ticket) => (
          <Ticket key={ticket.lead.workItemId} {...ticket} />
        ))}
        {!shown.length && <p className="empty">{data ? "No ticket of this kind." : error ? "Nothing to show." : "Reading…"}</p>}
        {view.total > 0 && (
          <Pager
            view={view}
            size={size}
            label="Pages of tickets"
            onSize={(next) => {
              setSize(next);
              turnTo(1);
            }}
            onPage={(next) => {
              turnTo(next);
              // The pager is under the list: a new page starts at its top, not its end.
              window.scrollTo(0, 0);
            }}
          />
        )}
      </div>
    </main>
  );
};
