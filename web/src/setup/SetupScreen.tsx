import { Icon } from "../shared/Icon";

/** GET /api/setup: what is stored already. */
export interface SetupStatus {
  model: boolean;
  github: boolean;
  tickets: boolean;
}

const GUIDE = "https://github.com/zack10/tickwright/blob/main/docs/guides/SETUP.md";

// shortcut: a step without a screen links to the guide until it has one (docs/plans/WEB_SETUP_DESIGN.md).
const SCREENS: Partial<Record<keyof SetupStatus, string>> = { model: "#/setup/model", github: "#/setup/github", tickets: "#/setup/tickets" };

const STEPS: Array<[keyof SetupStatus, string, string]> = [
  ["model", "Add a model", "Your API key, and the model that writes the code."],
  ["github", "Connect GitHub", "Where your code lives and pull requests open."],
  ["tickets", "Choose where tickets come from", "GitHub Issues or Trello. Needs GitHub first."],
];

export const SetupScreen = ({ status }: { status?: SetupStatus }) => {
  const left = status ? STEPS.filter(([key]) => !status[key]).length : 0;
  return (
    <main className="narrow">
      <h1>Get started</h1>
      <p className="muted">{!status ? "Reading…" : left ? `${left} ${left === 1 ? "thing" : "things"} left before Tickwright can take its first ticket.` : "Everything is set up. Tickwright can take tickets."}</p>
      <ol className="setup">
        <li className="card">
          <span className="num done"><Icon name="check" /></span>
          <span className="what"><strong>Server running</strong><span className="sub">The page is answering.</span></span>
          <span className="chip ok">Done</span>
        </li>
        {status &&
          STEPS.map(([key, title, text], index) => (
            <li key={key} className="card">
              <span className={status[key] ? "num done" : "num"}>{status[key] ? <Icon name="check" /> : index + 2}</span>
              <span className="what"><strong>{title}</strong><span className="sub">{text}</span></span>
              {status[key] && <span className="chip ok">Done</span>}
              {SCREENS[key] ? (
                <a className={status[key] ? "action" : "action primary"} href={SCREENS[key]}>{status[key] ? "Change" : "Set up"}</a>
              ) : (
                !status[key] && <a className="action" href={GUIDE} target="_blank" rel="noreferrer">How to do this</a>
              )}
            </li>
          ))}
      </ol>
    </main>
  );
};
