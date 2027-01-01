import { useState } from "react";
import { compact, dollars } from "../cost/cost";
import { allowed, attention, fullness, movedAway, Project, resetDay, Setting, sharedBy } from "./allowance";
import { Icon } from "./Icon";

const Bar = ({ used, max, label }: { used: number; max: number; label: string }) => {
  const { bar, state } = fullness(used, max);
  return <div className={`allowancebar ${state}`} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={bar}><div style={{ width: `${bar}%` }} /></div>;
};

/** A month's tokens against the allowance, in full: how much, what is left, what it cost and when it starts again. */
export const Allowance = ({ month, max, resetsAt, label }: { month: Project["month"]; max: number; resetsAt: string; label: string }) => {
  const { percent, state } = fullness(month.tokens, max);
  const left = max - month.tokens;
  return (
    <div className="allowance">
      <div className="split">
        <span><strong className="big">{compact(month.tokens)}</strong> <span className="muted">of {compact(max)} tokens</span></span>
        <strong className={`share ${state}`}>{percent}%</strong>
      </div>
      <Bar used={month.tokens} max={max} label={label} />
      <div className="split sub">
        <span>{left > 0 ? `${compact(left)} left` : left < 0 ? `${compact(-left)} over` : "None left"}{month.cost !== null && ` · about ${dollars(month.cost)} so far`}</span>
        <span>Starts again on {resetDay(resetsAt)}</span>
      </div>
      {state === "near" && <p className="notice warn">Most of the allowance is used. Nothing stops yet.</p>}
      {state === "full" && <p className="notice danger">The allowance is used up. Runs already going finish; new ones wait until {resetDay(resetsAt)} or until you raise it.</p>}
    </div>
  );
};

/** On the Runs page, for several projects: one card however many there are, which opens to all of them. */
const ManyAllowances = ({ projects, day }: { projects: Project[]; day: string }) => {
  const [open, setOpen] = useState(false);
  const loud = attention(projects, day);
  const amounts = ({ name, monthlyTokens, month }: Project) => {
    const { percent, state } = fullness(month.tokens, monthlyTokens!);
    return {
      bar: <Bar used={month.tokens} max={monthlyTokens!} label={`Tokens ${name} used this month`} />,
      used: <span className="muted">{compact(month.tokens)} of {compact(monthlyTokens!)}</span>,
      share: <strong className={`share ${state}`}>{percent}%</strong>,
    };
  };
  const first = amounts(projects[0]);
  const fold = <span className="muted count">{projects.length} projects <span className="fold"><Icon name="chevron" size={16} /></span></span>;
  return (
    <section className={`card allowances ${loud?.state ?? ""}`} aria-label="Tokens this month">
      {loud ? (
        <div className="split head">
          <div className="what"><strong>{loud.title}</strong><span className="sub">{loud.body}</span></div>
          <a className="action primary" href="#/setup/projects">Raise the allowance</a>
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{fold}</button>
        </div>
      ) : (
        <button type="button" className="head" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <strong className="which">Tokens this month</strong> : <><span className="which"><span className="muted">Tokens this month</span> <strong>{projects[0].name}</strong></span>{first.bar}<span className="amount">{first.used} {first.share}</span></>}
          {fold}
        </button>
      )}
      {open && (
        <div className="all">
          {projects.map((project) => {
            const { bar, used, share } = amounts(project);
            return <div key={project.id} className="row"><strong>{project.name}</strong>{bar}{used}{share}</div>;
          })}
          <div className="split"><span className="muted">All start again on {day}</span><a href="#/setup/projects">Change the allowances</a></div>
        </div>
      )}
    </section>
  );
};

/** On the Runs page: a quiet line for the project with an allowance, louder from 80%; several share one card. */
export const AllowanceLines = ({ setting, repository }: { setting?: Setting; repository?: string }) => {
  if (!setting) return null;
  const projects = allowed(setting.projects, repository);
  if (projects.length > 1) return <ManyAllowances projects={projects} day={resetDay(setting.limits.monthResetsAt)} />;
  return projects.map(({ id, repositories, monthlyTokens, month }) => {
    const max = monthlyTokens!;
    const { percent, state } = fullness(month.tokens, max);
    const shared = sharedBy(repositories);
    const amount = <><strong>{compact(month.tokens)}</strong> <span className="muted">of {compact(max)} tokens</span> <strong>{percent}%</strong></>;
    const bar = <Bar used={month.tokens} max={max} label={`Tokens used this month by ${shared}`} />;
    if (state === "normal")
      return (
        <a key={id} className="card allowanceline" href="#/cost">
          <span className="split"><span><strong>Tokens this month</strong> <span className="muted">{shared}</span></span><span>{amount}</span></span>
          {bar}
        </a>
      );
    const day = resetDay(setting.limits.monthResetsAt);
    return (
      <section key={id} className={`card allowanceline ${state}`} aria-label={`Tokens this month, ${shared}`}>
        <div className="split">
          <div className="what">
            <strong>{state === "full" ? "The tokens for this month are used up" : `${percent}% of the tokens for this month are used`}</strong>
            <span className="sub">Shared by {shared}. {state === "full" ? `Runs already going finish; new ones wait until ${day}, or until you raise the allowance.` : "Nothing stops yet. When they are used up, new runs wait."}</span>
          </div>
          <a className="action primary" href="#/setup/projects">Raise the allowance</a>
        </div>
        {bar}
        <div className="split sub"><span>{amount}</span><span>Starts again on {day}</span></div>
      </section>
    );
  });
};

/** On the Cost page: every project's month, the fullest first, and which of its repositories used it. */
export const MonthCard = ({ setting }: { setting?: Setting }) => {
  const limited = allowed(setting?.projects ?? []);
  const shown = [...limited, ...(setting?.projects.filter((project) => !project.monthlyTokens && project.month.tokens) ?? [])];
  if (!setting || !shown.length) return null;
  const parts = (project: Project) => (
    <div className="parts">
      {project.repositories.filter((repository) => repository.tokens).map((repository) => (
        <div key={repository.name}>
          <div className="split"><span>{repository.name}</span><span className="muted">{compact(repository.tokens)}, {repository.runs} {repository.runs === 1 ? "run" : "runs"}</span></div>
          <div className="allowancebar part" aria-hidden="true"><div style={{ width: `${(repository.tokens / project.month.tokens) * 100}%` }} /></div>
        </div>
      ))}
      {movedAway(project) > 0 && <div className="split"><span className="muted">Moved to another project since</span><span className="muted">{compact(movedAway(project))}</span></div>}
    </div>
  );
  return (
    <section className="card month" aria-labelledby="month">
      <div className="split"><h2 id="month">This month</h2><a href="#/setup/projects">Change the allowance</a></div>
      {shown.map((project) => {
        const { id, name, model, monthlyTokens, month } = project;
        return (
        <div key={id} className="project">
          <div className="split">
            <span><strong>{name}</strong> <span className="sub">{model}</span></span>
            {!monthlyTokens && <span className="sub">{compact(month.tokens)} tokens{month.cost !== null && `, about ${dollars(month.cost)}`} · each run has its own limit</span>}
          </div>
          {monthlyTokens && <Allowance month={month} max={monthlyTokens} resetsAt={setting.limits.monthResetsAt} label={`Tokens ${name} used this month`} />}
          {monthlyTokens && month.tokens > 0 && (limited.length > 1 ? <details className="why"><summary>By repository</summary>{parts(project)}</details> : parts(project))}
        </div>
        );
      })}
    </section>
  );
};
