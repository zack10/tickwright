import { useEffect, useState } from "react";
import { Build } from "./shared/Build";
import { CostScreen } from "./cost/CostScreen";
import { Icon } from "./shared/Icon";
import { PricesScreen } from "./cost/PricesScreen";
import { ModelScreen } from "./setup/ModelScreen";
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
  const onModel = hash === "#/setup/model";
  const onSetup = hash === "#/setup" || onModel;
  const { data: setup } = useRead<SetupStatus>("/api/setup", null, hash);
  // Opens by itself only on the bare address, so no link into the page is taken over.
  useEffect(() => {
    if (!window.location.hash && setup && !(setup.model && setup.github && setup.tickets)) window.location.hash = "#/setup";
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
            <a href="#/" aria-current={onCost || onNew || onSetup ? undefined : "page"}>Runs</a>
            <a href="#/cost" aria-current={onCost ? "page" : undefined}>Cost</a>
            <a href="#/whats-new" aria-current={onNew ? "page" : undefined}>What's new</a>
          </nav>
        </div>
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
      </header>
      {runId ? <RunScreen key={runId} id={runId} /> : onModel ? <ModelScreen /> : onSetup ? <SetupScreen status={setup} /> : onPrices ? <PricesScreen /> : onCost ? <CostScreen /> : onNew ? <WhatsNewScreen /> : <RunsScreen />}
    </>
  );
};
