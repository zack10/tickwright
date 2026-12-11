import { useRead } from "./api";
import { buildLabels } from "./model";

// Set when the page is built (vite.config.ts): the git description of the commit, or "unknown".
declare const __PAGE_BUILD__: string;

/** Which build the app and this page are, so a person can tell what runs after a rebuild. */
export const Build = () => {
  // Read once: a build changes only when the container is replaced, and a page reload follows.
  const { data } = useRead<{ version: string; build: string }>("/health", null);
  const { app, page, differ } = buildLabels(data, __PAGE_BUILD__);
  return (
    <span className={`build${differ ? " differ" : ""}`} title={differ ? "The app and this page were built from different commits" : "What the app and this page were built from"}>
      App {app ?? "…"} · Page {page}
    </span>
  );
};
