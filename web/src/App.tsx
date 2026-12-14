import { useEffect, useState } from "react";
import { Build } from "./shared/Build";
import { CostScreen } from "./cost/CostScreen";
import { Icon } from "./shared/Icon";
import { PricesScreen } from "./cost/PricesScreen";
import { RunScreen } from "./runs/RunScreen";
import { RunsScreen } from "./runs/RunsScreen";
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
            <a href="#/" aria-current={onCost || onNew ? undefined : "page"}>Runs</a>
            <span className="later">Repositories · not yet</span>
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
      {runId ? <RunScreen key={runId} id={runId} /> : onPrices ? <PricesScreen /> : onCost ? <CostScreen /> : onNew ? <WhatsNewScreen /> : <RunsScreen />}
    </>
  );
};
