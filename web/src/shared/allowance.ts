/** A project as GET /api/setup/model lists it: its model (without the key), its repositories and its tokens this month. */
export interface Project {
  /** Missing before the first model is saved on a new install, which makes the project. */
  id?: string;
  name: string;
  repositories: Array<{ name: string; tokens: number; runs: number }>;
  provider: string | null;
  model: string | null;
  hasKey: boolean;
  /** Tokens all its runs share in a month; null: each run has its own limit. */
  monthlyTokens: number | null;
  /** `cost` is null when a model it used has no price; `costPerMillion` is on its model now, from its own runs. */
  month: { tokens: number; cost: number | null; lastTokens: number; costPerMillion: number | null };
}

export interface Setting {
  providers: Array<{ key: string; label: string }>;
  projects: Project[];
  limits: { run: number; day: number; usedToday: number; resetsAt: string; monthResetsAt: string };
}

/** What can be set as a month's tokens, and the slider that does it (the run limits' shape, setup/repositories.ts). */
export const ALLOWANCE = { min: 1_000_000, max: 1_000_000_000, standard: 50_000_000 };
export const ALLOWANCE_KIND = { per: 1_000_000, tenths: false, stops: [5, 10, 15, 20, 25, 30, 40, 50, 60, 70, 80, 90, 100, 125, 150, 200, 250, 300, 400, 500, 750], marks: [100, 200, 500] };

/** How full an allowance is: a warning from 80%, and used up at all of it. The percent is rounded down, so 100% is never shown early. */
export const fullness = (used: number, max: number) => {
  const percent = Math.floor((used / max) * 100);
  return { percent, bar: Math.min(100, percent), state: used >= max ? ("full" as const) : percent >= 80 ? ("near" as const) : ("normal" as const) };
};

/** The day a new month's tokens start; the month is UTC everywhere, so it is not turned into the reader's own time. */
export const resetDay = (at: string) => new Date(at).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

/** Who shares an allowance, by name while there are at most two. */
export const sharedBy = (repositories: Array<{ name: string }>) =>
  repositories.length > 2 ? `${repositories.length} repositories` : repositories.map(({ name }) => name.slice(name.indexOf("/") + 1)).join(", ") || "no repository yet";
