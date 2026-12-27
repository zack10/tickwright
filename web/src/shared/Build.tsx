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
    <span className="chipinfo">
      {/* Focusable, so a tap opens it on a phone, where a title never shows. */}
      <span className={`chip build${differ ? " warn" : ""}`} tabIndex={0} aria-describedby="build-help">
        {short}
        {differ ? " · page differs" : ""}
      </span>
      <span id="build-help" role="tooltip" className="tip">
        <b>{differ ? "The page and the app don't match" : "Tickwright's version"}</b>
        {differ && <span className="built">Page <code>{__PAGE_BUILD__}</code></span>}
        <span className="built">{differ ? "App" : "Build"} <code>{label}</code></span>
        {differ && <span className="quiet">They were built from different commits. Rebuild both.</span>}
      </span>
    </span>
  );
};
