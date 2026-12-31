/** One run limit of a repository, in the API's unit: its own value (null: none), what applies without one, and what the API accepts. */
export interface Limit {
  own: number | null;
  standard: number;
  min: number;
  max: number;
}

/** The limits in the order the page lists them; `per` is how many of the API's units one of the page's is. */
export const LIMITS = [
  { name: "maxRunSeconds", label: "Time per run", field: "Time per run, in minutes", unit: "minutes", per: 60, tenths: false },
  { name: "maxAgentSteps", label: "Agent steps per attempt", field: "Agent steps per attempt", unit: "steps", per: 1, tenths: false },
  { name: "maxRunTokens", label: "Tokens per run", field: "Tokens per run, in millions", unit: "million", per: 1_000_000, tenths: true },
  { name: "maxChangedFiles", label: "Changed files", field: "Files one change may touch", unit: "files", per: 1, tenths: false },
  { name: "maxInstructionChars", label: "Project instructions", field: "Project instructions read, in characters", unit: "characters", per: 1, tenths: false },
] as const;
export type LimitKind = (typeof LIMITS)[number];

/** A limit in the page's unit, with at most one decimal. */
export const shownLimit = (kind: Pick<LimitKind, "per">, value: number) => (value / kind.per).toLocaleString("en-US", { maximumFractionDigits: 1 });

/** What a field holds, in the API's unit: a value, undefined for the default, or what is wrong with it. */
export const readLimit = (kind: Pick<LimitKind, "per" | "tenths">, limit: Limit, text: string): { value?: number; error?: string } => {
  const typed = text.trim();
  if (!typed) return {};
  // A value set through the API can be finer than the page shows (1,000 seconds); left as it was, it is kept exactly.
  if (limit.own !== null && typed === shownLimit(kind, limit.own)) return { value: limit.own };
  const error = `Enter a ${kind.tenths ? "number" : "whole number"} from ${shownLimit(kind, limit.min)} to ${shownLimit(kind, limit.max)}${kind.tenths ? ", like 2.5" : ""}.`;
  // Commas only between thousands: "2,5" must not be read as 25.
  if (!/^([0-9]+|[0-9]{1,3}(,[0-9]{3})+)([.][0-9])?$/.test(typed) || (!kind.tenths && typed.includes("."))) return { error };
  const value = Math.round(Number(typed.replace(/,/g, "")) * kind.per);
  return value < limit.min || value > limit.max ? { error } : { value };
};

export interface Repository {
  id: string;
  name: string;
  project: string;
  reviewers: string[];
  reviewBots: string[];
  limits: Record<LimitKind["name"], Limit>;
  sources: Array<{ name: string; details: Array<{ label: string; value: string }>; error: string | null; checkedAt: string | null }>;
  environment: { hash: string; image?: string; setup: string[]; checks: Record<string, string[]>; env: Record<string, string>; dependencyFiles?: string[]; rationale: string; runId: string } | null;
}

/** What a person has to do about a repository, the most pressing first. */
export const stateOf = (repository: Pick<Repository, "environment" | "sources">) => {
  if (repository.environment) return { tone: "warn", text: "Environment waits for you" };
  if (repository.sources.some((source) => source.error)) return { tone: "danger", text: "Not connected" };
  if (!repository.sources.length) return { tone: "", text: "No tickets" };
  return { tone: "ok", text: "Ready" };
};
