/** One run limit of a repository, in the API's unit: its own value (null: none), what applies without one, and what the API accepts. */
export interface Limit {
  own: number | null;
  standard: number;
  min: number;
  max: number;
}

const every = (from: number, to: number, step: number) => Array.from({ length: (to - from) / step + 1 }, (_, n) => from + n * step);

/**
 * The limits in the order the page lists them; `per` is how many of the API's units one of the page's is.
 * `stops` are the slider's values in the page's unit, closer together where values are small; `marks` are those named under it.
 */
export const LIMITS = [
  { name: "maxRunSeconds", label: "Time per run", field: "Time per run, in minutes", unit: "minutes", per: 60, tenths: false, stops: [...every(5, 60, 5), ...every(75, 120, 15), ...every(150, 240, 30)], marks: [30, 60, 120] },
  { name: "maxAgentSteps", label: "Agent steps per attempt", field: "Agent steps per attempt", unit: "steps", per: 1, tenths: false, stops: every(5, 200, 5), marks: [50, 100, 150] },
  { name: "maxRunTokens", label: "Tokens per run", field: "Tokens per run, in millions", unit: "million", per: 1_000_000, tenths: true, stops: [0.2, 0.5, ...every(1, 10, 1), 12, 15, 20, 25, 30, 40, 50], marks: [5, 10] },
  { name: "maxChangedFiles", label: "Changed files", field: "Files one change may touch", unit: "files", per: 1, tenths: false, stops: [1, 2, 3, 4, 5, 10, 15, 20, 25, 30, 40, 50, 75, 100, 150, 200, 300, 500, 1000], marks: [20, 100] },
  { name: "maxInstructionChars", label: "Project instructions", field: "Project instructions read, in characters", unit: "characters", per: 1, tenths: false, stops: [1000, 2000, 5000, 10_000, 15_000, ...every(20_000, 100_000, 10_000), 125_000, 150_000, 175_000, 200_000], marks: [20_000, 60_000] },
] as const;
export type LimitKind = (typeof LIMITS)[number];
/** What the number box and the slider need of a limit; a project's monthly allowance has the same. */
export interface SliderKind {
  per: number;
  tenths: boolean;
  stops: readonly number[];
  marks: readonly number[];
}

/** A limit in the page's unit, with at most one decimal. */
export const shownLimit = (kind: Pick<SliderKind, "per">, value: number) => (value / kind.per).toLocaleString("en-US", { maximumFractionDigits: 1 });

/** A limit in words: time in hours and minutes, the others with their unit; `short` names a mark. */
export const spokenLimit = (kind: Pick<LimitKind, "name" | "per" | "unit">, value: number, short = false) => {
  if (kind.name !== "maxRunSeconds") return short ? shownLimit(kind, value) : `${shownLimit(kind, value)} ${kind.unit}`;
  const tenths = Math.round(value / 6);
  const hours = Math.floor(tenths / 600);
  const minutes = (tenths % 600) / 10;
  const part = (count: number, name: string, brief: string) => (count ? [`${count} ${short ? brief : count === 1 ? name : `${name}s`}`] : []);
  return [...part(hours, "hour", "h"), ...part(minutes, "minute", "min")].join(" ");
};

/** A limit's slider, in the API's unit: its stops, and the marks with room for their names; the default and both ends come first. */
export const sliderOf = (kind: Pick<SliderKind, "per" | "stops" | "marks">, { min, max, standard }: Limit) => {
  const inRange = (values: number[]) => values.filter((value) => value >= min && value <= max);
  const inApi = (values: readonly number[]) => values.map((value) => Math.round(value * kind.per));
  const stops = [...new Set(inRange([min, standard, max, ...inApi(kind.stops)]))].sort((a, b) => a - b);
  const at = (value: number) => stops.indexOf(value) / (stops.length - 1);
  const marks: Array<{ value: number; at: number }> = [];
  for (const value of inRange([standard, min, max, ...inApi(kind.marks)])) {
    if (marks.every((mark) => Math.abs(mark.at - at(value)) > 0.15)) marks.push({ value, at: at(value) });
  }
  return { stops, marks: marks.sort((a, b) => a.at - b.at) };
};

/** The stop closest to a value: one typed between two stops is kept, only the handle is rounded. */
export const nearestStop = (stops: number[], value: number) => stops.reduce((best, stop, n) => (Math.abs(stop - value) < Math.abs(stops[best] - value) ? n : best), 0);

/** What a field holds, in the API's unit: a value, undefined for the default, or what is wrong with it. */
export const readLimit = (kind: Pick<SliderKind, "per" | "tenths">, limit: Limit, text: string): { value?: number; error?: string } => {
  const typed = text.trim();
  if (!typed) return {};
  // A value set through the API can be finer than the page shows (1,000 seconds); left as it was, it is kept exactly.
  if (limit.own !== null && typed === shownLimit(kind, limit.own)) return { value: limit.own };
  const error = `Enter a ${kind.tenths ? "number" : "whole number"} from ${shownLimit(kind, limit.min)} to ${shownLimit(kind, limit.max)}${kind.tenths ? ", like 2.5" : ""}.`;
  // Commas only between thousands: "2,5" must not be read as 25.
  if (!/^([0-9]+|[0-9]{1,3}(,[0-9]{3})+)([.][0-9])?$/.test(typed) || (!kind.tenths && typed.includes("."))) return { error };
  const value = Math.round(Number(typed.replace(/,/g, "")) * kind.per);
  if (value < limit.min || value > limit.max) return { error };
  return value === limit.standard ? {} : { value };
};

export interface Repository {
  id: string;
  name: string;
  project: string;
  /** Its project's monthly allowance, which takes the place of a run's token limit; null without one. */
  monthlyTokens: number | null;
  reviewers: string[];
  reviewBots: string[];
  limits: Record<LimitKind["name"], Limit>;
  sources: Array<{ name: string; details: Array<{ label: string; value: string }>; error: string | null; checkedAt: string | null }>;
  environment: { hash: string; image?: string; setup: string[]; checks: Record<string, string[]>; env: Record<string, string>; dependencyFiles?: string[]; rationale: string; runId: string } | null;
}

/** Whether two lists name the same people or bots, in any order. */
export const sameNames = (one: string[], other: string[]) => one.length === other.length && one.every((name) => other.includes(name));

/** What a person has to do about a repository, the most pressing first. */
export const stateOf = (repository: Pick<Repository, "environment" | "sources">) => {
  if (repository.environment) return { tone: "warn", text: "Environment waits for you" };
  if (repository.sources.some((source) => source.error)) return { tone: "danger", text: "Not connected" };
  if (!repository.sources.length) return { tone: "", text: "No tickets" };
  return { tone: "ok", text: "Ready" };
};
