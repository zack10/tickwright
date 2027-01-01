import { compact, dollars } from "../cost/cost";
import { fullness, Project, resetDay, Setting, sharedBy } from "./allowance";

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

/** On the Runs page: one quiet line per project with an allowance, louder from 80%. */
export const AllowanceLines = ({ setting }: { setting?: Setting }) =>
  setting?.projects.map(({ id, repositories, monthlyTokens: max, month }) => {
    if (!max) return null;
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

/** On the Cost page: every project's month, and which of its repositories used it. */
export const MonthCard = ({ setting }: { setting?: Setting }) => {
  const shown = setting?.projects.filter((project) => project.monthlyTokens || project.month.tokens) ?? [];
  if (!setting || !shown.length) return null;
  return (
    <section className="card month" aria-labelledby="month">
      <div className="split"><h2 id="month">This month</h2><a href="#/setup/projects">Change the allowance</a></div>
      {shown.map(({ id, name, model, repositories, monthlyTokens, month }) => (
        <div key={id} className="project">
          <div className="split">
            <span><strong>{name}</strong> <span className="sub">{model}</span></span>
            {!monthlyTokens && <span className="sub">{compact(month.tokens)} tokens{month.cost !== null && `, about ${dollars(month.cost)}`} · each run has its own limit</span>}
          </div>
          {monthlyTokens && <Allowance month={month} max={monthlyTokens} resetsAt={setting.limits.monthResetsAt} label={`Tokens ${name} used this month`} />}
          {monthlyTokens && (
            <div className="parts">
              {repositories.filter((repository) => repository.tokens).map((repository) => (
                <div key={repository.name}>
                  <div className="split"><span>{repository.name}</span><span className="muted">{compact(repository.tokens)}, {repository.runs} {repository.runs === 1 ? "run" : "runs"}</span></div>
                  <div className="allowancebar part" aria-hidden="true"><div style={{ width: `${(repository.tokens / month.tokens) * 100}%` }} /></div>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </section>
  );
};
