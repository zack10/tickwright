import { useRead } from "./api";
import { buildLabels } from "./model";

// Set when the page is built (vite.config.ts): the git description of the commit, or "unknown".
declare const __PAGE_BUILD__: string;

/** One version for the whole product; it says more only when the page and the backend were built apart. */
export const Build = () => {
  // Read once: a build changes only when the container is replaced, and a page reload follows.
  const { data } = useRead<{ version: string; build: string }>("/health", null);
  const { label, differ } = buildLabels(data, __PAGE_BUILD__);
  if (!label) return null;
  return (
    <footer className={`build${differ ? " differ" : ""}`}>
      {differ ? `The page (${__PAGE_BUILD__}) and the backend (${label}) were built from different commits. Rebuild both.` : `Tickwright ${label}`}
    </footer>
  );
};
