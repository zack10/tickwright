import { useEffect, useMemo, useState } from "react";
import { Setting } from "../shared/allowance";
import { MonthCard } from "../shared/AllowanceBar";
import { useKept, useRead } from "../shared/api";
import { CostBreakdowns } from "./CostBreakdowns";
import { Pager, usePageSize } from "../shared/Pager";
import { Picker } from "../shared/Picker";
import { SectionBar } from "./SectionBar";
import {
  chartDays,
  attemptSplit,
  chartScale,
  compact,
  CostFilters,
  CostRun,
  dollars,
  legendOf,
  OUTCOMES,
  outcomeChip,
  outcomeCounts,
  percent,
  PERIODS,
  segmentsOf,
  RunsPage,
  savedFilters,
  SortKey,
  Split,
  summaryPath,
  tipSide,
  tokenText,
  tooltipOf,
  UsageSummary,
} from "./cost";
import { ago } from "../runs/model";

// A shorter period shows fewer bars: the days before it were not read, and would show as quiet days.
const CHART_DAYS = 14;

const Card = ({ label, value, note, quiet }: { label: string; value: string; note: string; quiet?: boolean }) => (
  <div className="card stat">
    <div className="k">{label}</div>
    <div className={`v${quiet ? " quiet" : ""}`}>{value}</div>
    <div className="k">{note}</div>
  </div>
);

const Chart = ({ summary, period }: { summary: UsageSummary; period: number }) => {
  const [split, setSplit] = useState<Split>("purpose");
  const count = Math.min(CHART_DAYS, period);
  const days = chartDays(summary.perDay, count);
  const order = summary.perModel.map((m) => `${m.provider}/${m.model}`);
  const { max, limitDrawn } = chartScale(days, summary.today.limit);
  const legend = legendOf(days, split, order);
  return (
    <figure className="card chart">
      <figcaption>
        <b>Tokens per day, last {count} days</b>
        <span className="legend">
          {legend.map((part) => (
            <span key={part.key}>
              <i className={`s${part.colour}`} />
              {part.label}
            </span>
          ))}
        </span>
        <span className="filters" role="group" aria-label="Split the bars by">
          {(["purpose", "model"] as const).map((key) => (
            <button key={key} type="button" aria-pressed={split === key} onClick={() => setSplit(key)}>
              By {key}
            </button>
          ))}
        </span>
      </figcaption>
      <ol className="bars">
        {limitDrawn && <li className="limit" aria-hidden="true" />}
        {days.map((day, index) => {
          const parts = segmentsOf(day, split, order);
          const tip = tooltipOf(day, split, order);
          const text = `${day.label}: ${tokenText(day.tokens)} tokens${parts.length ? ` (${parts.map((p) => `${p.label} ${tokenText(p.tokens)}`).join(", ")})` : ""}`;
          return (
            // Focusable, so the tooltip opens from the keyboard and on a tap; it is decoration for what the label already says.
            <li key={day.day} tabIndex={0} aria-label={text}>
              <div className="stack">
                {parts.map((part) => (
                  <div key={part.key} className={`s${part.colour}`} style={{ height: `${(part.tokens / max) * 100}%` }} />
                ))}
              </div>
              <span className="day">{day.label}</span>
              <div className={`tip ${tipSide(index, days.length)}`} aria-hidden="true">
                <b>{tip.title}</b>
                <div className="total">
                  {tokenText(tip.total)} tokens{tip.calls ? ` · ${tokenText(tip.calls)} calls` : ""}
                </div>
                {tip.rows.map((row) => (
                  <div key={row.key} className="part">
                    <i className={`s${row.colour}`} />
                    <span>{row.label}</span>
                    <span className="n">{tokenText(row.tokens)}</span>
                    <span className="n pct">{percent(row.share)}</span>
                  </div>
                ))}
                {!tip.rows.length && <div className="quiet">No model calls this day.</div>}
              </div>
            </li>
          );
        })}
      </ol>
      <p className="sub">
        Tallest day {compact(Math.max(...days.map((d) => d.tokens)))}.{" "}
        {limitDrawn ? "The line is the daily limit." : `The daily limit (${compact(summary.today.limit)}) is not drawn: no day is near half of it.`}
      </p>
    </figure>
  );
};

// Not recorded on a call, so worked out from when each plan was submitted and each attempt started.
const RunDetails = ({ run }: { run: CostRun }) => {
  const split = attemptSplit(run.attempts);
  return (
    <details className="why">
      <summary>Plans and attempts</summary>
      <ul>
        {run.planVersions.map((p) => (
          <li key={`p${p.version}`}>Plan {p.version}: {tokenText(p.tokens)} tokens</li>
        ))}
        {run.attempts.map((a) => (
          <li key={`a${a.number}`}>
            Attempt {a.number}: {tokenText(a.tokens)} tokens{a.rejected ? ", rejected by the diff review" : ""}
            {a.issues.map((issue, i) => (
              <div key={i} className="sub">{issue}</div>
            ))}
          </li>
        ))}
      </ul>
      {run.attempts.length > 1 && (
        <p className="sub">
          First attempt {tokenText(split.first)}, later attempts {tokenText(split.later)}.
        </p>
      )}
      <p className="sub">Where two attempts or plans touch, a call can land in its neighbour, so these are approximate.</p>
    </details>
  );
};

const COLUMNS: Array<[SortKey, string, boolean]> = [
  ["title", "Run", false],
  ["planTokens", "Plans", true],
  ["changeTokens", "Change", true],
  ["roundTokens", "Rounds", true],
  ["tokens", "Tokens", true],
];

const Runs = ({ summary, asked, ask }: { summary: UsageSummary; asked: RunsPage; ask: (change: Partial<RunsPage>) => void }) => {
  const runs = summary.perRun;
  const view = summary.runsPage;
  const head = (key: SortKey, label: string, number: boolean) => (
    <th key={key} className={number ? "n" : ""} aria-sort={asked.sort === key ? (asked.descending ? "descending" : "ascending") : "none"}>
      <button
        type="button"
        onClick={() => ask({ sort: key, descending: asked.sort === key ? !asked.descending : key !== "title", page: 1 })}
      >
        {label}
        {asked.sort === key ? (asked.descending ? " ↓" : " ↑") : ""}
      </button>
    </th>
  );
  return (
    <div className="card runs">
      <div className="tablewrap">
        <table className="cards sortable">
          <thead>
            <tr>
              {head("title", "Run", false)}
              <th>How it ended</th>
              {COLUMNS.slice(1).map(([key, label, number]) => head(key, label, number))}
              <th className="n">Cost</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => {
              const chip = outcomeChip(run.outcome);
              return (
                <tr key={run.id}>
                  <td>
                    <a href={`#/runs/${run.id}`}>{run.title}</a>
                    <span className="sub">
                      {run.repository} · {run.models.join(", ")} · {ago(run.createdAt)}
                    </span>
                    {(run.attempts.length > 0 || run.planVersions.length > 0) && <RunDetails run={run} />}
                  </td>
                  <td>
                    <span className={`chip ${chip.tone}`}>{chip.label}</span>
                  </td>
                  <td className="n" data-label="Plans">{tokenText(run.planTokens)}</td>
                  <td className="n" data-label="Change">{tokenText(run.changeTokens)}</td>
                  <td className="n" data-label="Rounds">{tokenText(run.roundTokens)}</td>
                  <td className="n strong" data-label="Tokens">{tokenText(run.tokens)}</td>
                  <td className="n" data-label="Cost">{dollars(run.cost)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!runs.length && <p className="empty">No run used a model in this period.</p>}
      {view.total > 0 && (
        <Pager
          view={view}
          size={asked.size}
          label="Pages of runs"
          onSize={(size) => ask({ size, page: 1 })}
          onPage={(page) => ask({ page })}
        />
      )}
    </div>
  );
};

export const CostScreen = () => {
  // Kept for the tab, so coming back shows what was being looked at; the repository chosen on the Runs list carries over too.
  const [filters, setFilters] = useState<CostFilters>(() => savedFilters(sessionStorage.getItem("costFilters"), sessionStorage.getItem("repository")));
  const [size, setSize] = usePageSize("costPageSize");
  const [table, setTable] = useState<Omit<RunsPage, "size">>({ sort: "createdAt", descending: true, page: 1 });
  const asked = { ...table, size };
  const askRuns = ({ size: next, ...change }: Partial<RunsPage>) => {
    if (next) setSize(next);
    setTable({ ...table, ...change });
  };
  const read = useRead<UsageSummary>(summaryPath(filters, Date.now(), asked), 60_000);
  const data = useKept(read.data, summaryPath(filters));
  const { error } = read;
  const { data: repositories } = useRead<Array<{ id: string; owner: string; name: string }>>("/api/repositories", null);
  const { data: setting } = useRead<Setting>("/api/setup/model", 60_000);
  // Kept from the unfiltered read: filtering to one model would otherwise leave that model alone in the list.
  const [models, setModels] = useState<string[]>([]);
  useEffect(() => {
    if (data && !filters.model) setModels(data.perModel.map((m) => m.model));
  }, [data, filters.model]);

  // Another period or filter is another list: its first page.
  const set = (change: Partial<CostFilters>) => {
    const next = { ...filters, ...change };
    sessionStorage.setItem("costFilters", JSON.stringify(next));
    setFilters(next);
    setTable({ ...table, page: 1 });
  };
  const counts = data && outcomeCounts(data);
  // Memoised: the bar listens for scrolling afresh when the list changes, not on every render.
  const sections = useMemo(
    () => [
      { id: "cost-overview", label: "Overview" },
      { id: "cost-daily", label: "Daily" },
      { id: "cost-runs", label: "Runs", count: data && tokenText(data.runsTotal) },
      { id: "cost-efficiency", label: "Efficiency" },
      { id: "cost-models", label: "Models", count: data && String(data.perModel.length) },
      { id: "cost-purposes", label: "Purposes", count: data && String(data.perPurpose.length) },
      { id: "cost-sources", label: "Ticket sources", count: data && String(data.perSource.length) },
      { id: "cost-repositories", label: "Repositories", count: data && String(data.perRepository.length) },
    ],
    [data],
  );

  return (
    <main className="narrow">
      <h1>Cost</h1>
      <p className="muted">What the model calls used, from every call recorded. Dollars show only for a model with a price, <a href="#/cost/prices">stored or set in its provider profile</a>.</p>
      {error && <p role="alert" className="notice danger">{error}</p>}

      {/* Above the filters: it is always the whole month of every project. */}
      <MonthCard setting={setting} />

      <div className="filters" role="group" aria-label="Filters">
        <Picker icon="calendar" aria-label="Period" value={filters.days} onChange={(event) => set({ days: Number(event.target.value) })}>
          {PERIODS.map((days) => (
            <option key={days} value={days}>
              Last {days} days
            </option>
          ))}
        </Picker>
        <Picker
          icon="repo"
          aria-label="Repository"
          value={filters.repositoryId ?? ""}
          onChange={(event) => {
            sessionStorage.setItem("repository", event.target.value);
            set({ repositoryId: event.target.value || undefined });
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
        <Picker icon="chip" aria-label="Model" value={filters.model ?? ""} onChange={(event) => set({ model: event.target.value || undefined })}>
          <option value="">All models</option>
          {/* A remembered model is listed before the unfiltered list has been read. */}
          {(filters.model && !models.includes(filters.model) ? [filters.model, ...models] : models).map((model) => (
            <option key={model} value={model}>
              {model}
            </option>
          ))}
        </Picker>
        <Picker icon="flag" aria-label="How a run ended" value={filters.outcome ?? ""} onChange={(event) => set({ outcome: event.target.value || undefined })}>
          <option value="">Any outcome</option>
          {OUTCOMES.map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </Picker>
      </div>

      {data && counts ? (
        <>
          <SectionBar sections={sections} />
          <div id="cost-overview" className="stats">
            <Card
              label="Today"
              value={tokenText(data.today.used)}
              note={`of ${tokenText(data.today.limit)} a day (${percent(data.today.limit ? data.today.used / data.today.limit : null)})`}
            />
            <Card label={`Last ${filters.days} days`} value={tokenText(data.totals.tokens)} note={`${tokenText(data.totals.calls)} calls in ${tokenText(data.runsTotal)} runs`} />
            <Card
              label="Per change merged as written"
              value={data.efficiency.tokensPerMergedAsWritten === null ? "–" : tokenText(Math.round(data.efficiency.tokensPerMergedAsWritten))}
              note={`${counts.asWritten} merged as written, ${counts.changed} merged after changes`}
              quiet={data.efficiency.tokensPerMergedAsWritten === null}
            />
            <Card
              label="Spent with no merged change"
              value={percent(data.efficiency.noMergedChangeShare)}
              note="of the tokens of runs that have ended"
              quiet={data.efficiency.noMergedChangeShare === null}
            />
            <Card
              label="Dollars"
              value={dollars(data.totals.cost)}
              note={data.totals.unpricedTokens ? `${tokenText(data.totals.unpricedTokens)} tokens have no price` : "every model has a price"}
              quiet={data.totals.cost === null}
            />
          </div>
          <div id="cost-daily">
            <Chart summary={data} period={filters.days} />
          </div>
          <div id="cost-runs">
            <Runs summary={data} asked={asked} ask={askRuns} />
          </div>
          <CostBreakdowns summary={data} />
        </>
      ) : (
        !error && <p className="muted">Reading…</p>
      )}
    </main>
  );
};
