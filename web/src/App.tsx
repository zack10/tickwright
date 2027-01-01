import { useEffect, useState } from "react";
import { Build } from "./shared/Build";
import { CostScreen } from "./cost/CostScreen";
import { Icon } from "./shared/Icon";
import { PricesScreen } from "./cost/PricesScreen";
import { ProjectsScreen } from "./setup/ProjectsScreen";
import { GitHubScreen } from "./setup/GitHubScreen";
import { TicketsScreen } from "./setup/TicketsScreen";
import { RepositoriesScreen } from "./setup/RepositoriesScreen";
import { RunScreen } from "./runs/RunScreen";
import { RunsScreen } from "./runs/RunsScreen";
import { useRead } from "./shared/api";
import { SetupScreen, SetupStatus } from "./setup/SetupScreen";
import { WhatsNewScreen } from "./whatsnew/WhatsNewScreen";

const systemDark = () => window.matchMedia("(prefers-color-scheme: dark)").matches;

export const App = () => {
  const [hash, setHash] = useState(window.location.hash);
  const [theme, setTheme] = useState(() => localStorage.getItem("theme") ?? (systemDark() ? "dark" : "light"));

  useEffect(() => {
    const changed = () => setHash(window.location.hash);
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const runId = /^#\/runs\/([0-9a-f-]{36})$/.exec(hash)?.[1];
  const onPrices = hash === "#/cost/prices";
  const onCost = hash === "#/cost" || onPrices;
  const onNew = hash === "#/whats-new";
  // Its address while it was the Models page.
  const onProjects = hash === "#/setup/projects" || hash === "#/setup/model";
  // With the project a repository is connected to, when the link came from its card.
  const gitHub = /^#\/setup\/github(?:\/([0-9a-f-]{36}))?$/.exec(hash);
  const onGitHub = gitHub !== null;
  const onSetupTickets = hash === "#/setup/tickets";
  // One repository's ticket settings live under Repositories; the old #/setup/tickets/<id> address still opens them.
  const repositoryTickets = /^#\/(?:repositories\/([0-9a-f-]{36})\/tickets|setup\/tickets\/([0-9a-f-]{36}))$/.exec(hash);
  const only = repositoryTickets?.[1] ?? repositoryTickets?.[2];
  const onTickets = onSetupTickets || only !== undefined;
  const onSetup = hash === "#/setup" || onProjects || onGitHub || onSetupTickets;
  const onRepositories = hash === "#/repositories" || only !== undefined;
  // GitHub sends the browser back to the bare address with a query: its screen reads it.
  useEffect(() => {
    if (/[?&](code|setup_action|installation_id)=/.test(window.location.search)) window.location.hash = "#/setup/github";
  }, []);
  const { data: setup } = useRead<SetupStatus>("/api/setup", null, hash);
  // Opens by itself only on the bare address, so no link into the page is taken over.
  useEffect(() => {
    if (!window.location.hash && !window.location.search && setup && !(setup.model && setup.github && setup.tickets)) window.location.hash = "#/setup";
  }, [setup]);
  const other = theme === "dark" ? "light" : "dark";

  return (
    <>
      <header>
        <div className="brandrow">
          <div className="brand">
            <span className="logo">
              <Icon name="logo" size={22} width={2.2} />
            </span>
            Tickwright
            <Build />
          </div>
          <nav aria-label="Sections">
            <a href="#/" aria-current={onCost || onNew || onSetup || onRepositories ? undefined : "page"}>Runs</a>
            <a href="#/repositories" aria-current={onRepositories ? "page" : undefined}>Repositories</a>
            <a href="#/cost" aria-current={onCost ? "page" : undefined}>Cost</a>
            <a href="#/whats-new" aria-current={onNew ? "page" : undefined}>What's new</a>
          </nav>
        </div>
        <div className="tools">
          <a className="themebutton wide" href="#/setup" title="Connect a model, GitHub and tickets" aria-current={onSetup ? "page" : undefined}>
            <Icon name="sliders" size={20} />
            <span>Setup</span>
          </a>
          <button
            type="button"
            className="themebutton"
            aria-label={`Switch to ${other} theme`}
            onClick={() => {
              localStorage.setItem("theme", other);
              setTheme(other);
            }}
          >
            <Icon name={theme === "dark" ? "sun" : "moon"} size={20} />
          </button>
        </div>
      </header>
      {runId ? <RunScreen key={runId} id={runId} /> : onProjects ? <ProjectsScreen /> : onGitHub ? <GitHubScreen key={hash} project={gitHub[1]} /> : onTickets ? <TicketsScreen key={hash} only={only} /> : onRepositories ? <RepositoriesScreen /> : onSetup ? <SetupScreen status={setup} /> : onPrices ? <PricesScreen /> : onCost ? <CostScreen /> : onNew ? <WhatsNewScreen /> : <RunsScreen />}
    </>
  );
};
