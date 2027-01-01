import { compact } from "../cost/cost";

/** A project as GET /api/setup/model lists it: its model (without the key), its repositories and its tokens this month. */
export interface Project {
  /** Missing before the first model is saved on a new install, which makes the project. */
  id?: string;
  name: string;
  /** No repositories and no past runs: it can be deleted. */
  empty: boolean;
  /** `busy`: a run of it has not ended, so it cannot be moved to another project. */
  repositories: Array<{ id: string; busy: boolean; name: string; tokens: number; runs: number }>;
  provider: string | null;
  model: string | null;
  /** A step's own model; null: the one above. */
  steps: Record<"plan" | "code" | "review", { provider: string; model: string } | null>;
  /** The providers it has a key for. */
  keys: string[];
  /** Tokens all its runs share in a month; null: each run has its own limit. */
  monthlyTokens: number | null;
  /** `cost` is null when a model it used has no price; `costPerMillion` is on its models now, from its own runs. */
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

/** What a project's next run can use, in words, for the choice of a project; `run` is a run's own limit. */
export const tokensLeft = ({ monthlyTokens, month }: Project, run: number) =>
  monthlyTokens ? `${compact(Math.max(0, monthlyTokens - month.tokens))} of ${compact(monthlyTokens)} left this month` : `each run up to ${compact(run)}`;

/** The day a new month's tokens start; the month is UTC everywhere, so it is not turned into the reader's own time. */
export const resetDay = (at: string) => new Date(at).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

/** Who shares an allowance, by name while there are at most two. */
export const sharedBy = (repositories: Array<{ name: string }>) =>
  repositories.length > 2 ? `${repositories.length} repositories` : repositories.map(({ name }) => name.slice(name.indexOf("/") + 1)).join(", ") || "no repository yet";

/** This month's tokens of repositories that were moved to another project since: they stay counted where they were used. */
export const movedAway = ({ month, repositories }: Project) => month.tokens - repositories.reduce((sum, { tokens }) => sum + tokens, 0);

/** The projects with an allowance, the fullest first, as it stops first; with a repository, only the project it is in. */
export const allowed = (projects: Project[], repository?: string) => {
  const share = (project: Project) => project.month.tokens / project.monthlyTokens!;
  return projects.filter((project) => project.monthlyTokens && (!repository || project.repositories.some(({ name }) => name === repository))).sort((a, b) => share(b) - share(a));
};

/** What the one card of several projects says once one of them is at 80%; nothing before that. */
export const attention = (projects: Project[], day: string) => {
  const of = (state: string) => projects.filter((project) => fullness(project.month.tokens, project.monthlyTokens!).state === state);
  const full = of("full"), near = of("near");
  const more = (count: number) => (count ? ` ${count} more ${count === 1 ? "project is" : "projects are"} above 80%.` : "");
  if (full.length)
    return {
      state: "full" as const,
      title: full.length === 1 ? `${full[0].name} has used up its tokens` : `${full.length} projects have used up their tokens`,
      body: `${full.length === 1 ? "Its" : "Their"} new runs wait until ${day}, or until you raise the allowance.${more(near.length)}`,
    };
  if (near.length)
    return {
      state: "near" as const,
      title: `${near[0].name} has used ${fullness(near[0].month.tokens, near[0].monthlyTokens!).percent}% of its tokens`,
      body: `Nothing stops yet. When they are used up, its new runs wait.${more(near.length - 1)}`,
    };
  return null;
};
