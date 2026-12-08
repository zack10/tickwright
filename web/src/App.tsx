import { useEffect, useState } from "react";
import { Icon } from "./Icon";
import { RunScreen } from "./RunScreen";
import { RunsScreen } from "./RunsScreen";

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
          </div>
          <nav aria-label="Sections">
            <span className="later">Approvals · not yet</span>
            <a href="#/" aria-current="page">Runs</a>
            <span className="later">Repositories · not yet</span>
            <span className="later">Cost · not yet</span>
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
      {runId ? <RunScreen key={runId} id={runId} /> : <RunsScreen />}
    </>
  );
};
