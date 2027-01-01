import { ComponentProps, useState } from "react";
import { useKept, useRead } from "../shared/api";
import { Setting } from "../shared/allowance";
import { AllowanceLines } from "../shared/AllowanceBar";
import { Icon } from "../shared/Icon";
import { Picker } from "../shared/Picker";
import { Pager, PageView, usePageSize } from "../shared/Pager";
import { ago, byTicket, Group, Outcome, outcomeInfo, repositoryOf, rowStatus, RunRow, titleOf } from "./model";

const FILTERS: Array<[Group | "all", string, ComponentProps<typeof Icon>["name"]]> = [
  ["all", "All", "list"],
  ["running", "Running", "play"],
  ["waiting", "Waiting for you", "clock"],
  ["blocked", "Blocked", "block"],
  ["done", "Done", "check"],
  ["canceled", "Canceled", "cross"],
];

const End = ({ run, outcome }: { run: RunRow; outcome?: Outcome | null }) => {
  const status = rowStatus(run);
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
          {total.toLocaleString("en-US")} runs of this ticket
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

/** One page of tickets as GET /api/executions/tickets gives it: every run of each ticket on the page, and how many tickets there are of each kind. */
interface Tickets extends PageView {
  runs: RunRow[];
  counts: Record<Group | "all", number>;
}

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
  // The server filters and cuts the page, so every ticket is reachable and the browser holds one page of them.
  const query = [`page=${page}`, `size=${size}`, ...(filter === "all" ? [] : [`group=${filter}`]), ...(repository ? [`repositoryId=${repository}`] : [])];
  const read = useRead<Tickets>(`/api/executions/tickets?${query.join("&")}`, 10_000);
  const data = useKept(read.data, repository);
  const { error } = read;
  const { data: repositories } = useRead<Array<{ id: string; owner: string; name: string }>>("/api/repositories", null);

  const { data: setting } = useRead<Setting>("/api/setup/model", 60_000);

  const chosen = repositories?.find((item) => item.id === repository);
  const tickets = byTicket(data?.runs ?? []);

  return (
    <main className="narrow">
      <h1>Runs</h1>
      <p className="muted">One row per ticket, the latest activity first. Open a run waiting for you to approve, ask for changes or reject.</p>
      {error && <p role="alert" className="notice danger">{error}</p>}

      <AllowanceLines setting={setting} repository={chosen && `${chosen.owner}/${chosen.name}`} />

      <div className="filters statuses" role="group" aria-label="Filter by status">
        {FILTERS.map(([key, label, icon]) => (
          <button
            key={key}
            type="button"
            aria-pressed={filter === key}
            data-group={key}
            onClick={() => {
              sessionStorage.setItem("runsFilter", key);
              setFilter(key);
              turnTo(1);
            }}
          >
            <Icon name={icon} size={15} />
            {label}
            {data && <span className={data.counts[key] ? "count" : "count none"}>{data.counts[key].toLocaleString("en-US")}</span>}
          </button>
        ))}
        <Picker
          icon="repo"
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
        </Picker>
      </div>

      <div className="card list">
        {tickets.map((ticket) => (
          <Ticket key={ticket.lead.workItemId} {...ticket} />
        ))}
        {!tickets.length && <p className="empty">{data ? "No ticket of this kind." : error ? "Nothing to show." : "Reading…"}</p>}
        {data && data.total > 0 && (
          <Pager
            view={data}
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
