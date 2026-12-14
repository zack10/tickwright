import { useRead } from "./api";
import { buildLabels } from "../runs/model";

// Set when the page is built (vite.config.ts): the git description of the commit, or "unknown".
declare const __PAGE_BUILD__: string;

/** One version for the whole product, beside the name; it turns amber only when the page and the backend were built apart. */
export const Build = () => {
  // Read once: a build changes only when the container is replaced, and a page reload follows.
  const { data } = useRead<{ version: string; build: string }>("/health", null);
  const { label, short, differ } = buildLabels(data, __PAGE_BUILD__);
  if (!label) return null;
  return (
    <span
      className={`chip build${differ ? " warn" : ""}`}
      title={differ ? `The page (${__PAGE_BUILD__}) and the backend (${label}) were built from different commits. Rebuild both.` : `Full build: ${label}`}
    >
      {short}
      {differ ? " · page differs" : ""}
    </span>
  );
};
