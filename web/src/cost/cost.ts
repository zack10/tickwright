// Turns the usage summary (GET /api/llm/usage/summary) into what the Cost tab shows. Nothing here claims more than the summary says.
import type { Tone } from "../runs/model";
import type { PageView } from "../shared/Pager";

export type RunOutcome = "merged_as_written" | "merged_changed" | "pr_open" | "in_progress" | "no_merged_change";

export interface CostRun {
  id: string;
  title: string;
  repository: string;
  createdAt: string;
  outcome: RunOutcome;
  models: string[];
  calls: number;
  tokens: number;
  planTokens: number;
  changeTokens: number;
  roundTokens: number;
  cost: number | null;
  planVersions: Array<{ version: number; tokens: number }>;
  attempts: CostAttempt[];
}

/** An attempt's calls are the change calls between its start and the next one's, so the split is approximate where two touch. */
export interface CostAttempt {
  number: number;
  tokens: number;
  rejected: boolean;
  issues: string[];
}

/** Tokens of the first attempt against all the later ones. */
export const attemptSplit = (attempts: CostAttempt[]) => ({
  first: attempts[0]?.tokens ?? 0,
  later: attempts.slice(1).reduce((sum, attempt) => sum + attempt.tokens, 0),
});

export interface ModelRow {
  provider: string;
  model: string;
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  tokens: number;
  cost: number | null;
  avgTokensPerCall: number;
  share: number | null;
  price: { inputPer1M: number; cachedPer1M?: number | null; outputPer1M: number } | null;
}

export interface PurposeRow {
  purpose: string;
  group: string;
  calls: number;
  tokens: number;
  share: number | null;
  cost: number | null;
}

export interface RepositoryRow {
  repositoryId: string;
  repository: string;
  runs: number;
  mergedAsWritten: number;
  mergedChanged: number;
  noMergedChange: number;
  tokens: number;
  tokensPerMergedChange: number | null;
}

/** A tracker's runs in one repository. */
export interface SourceRow extends Omit<RepositoryRow, "tokensPerMergedChange"> {
  source: string;
  open: number;
  inProgress: number;
  cost: number | null;
}

export interface Efficiency {
  tokensPerMergedAsWritten: number | null;
  tokensPerMerged: number | null;
  noMergedChangeShare: number | null;
  attemptsPerRun: number | null;
  cacheHitRate: number | null;
  reasoningShare: number | null;
  planningShare: number | null;
  roundsVsFirstChange: number | null;
}

export interface CostDay {
  day: string;
  tokens: number;
  calls: number;
  /** `setup` is missing from an app older than this page. */
  byGroup: { plan: number; change: number; setup?: number; other: number };
  byModel: Array<{ model: string; tokens: number }>;
}

export interface UsageSummary {
  totals: { tokens: number; calls: number; cost: number | null; unpricedTokens: number; unattributedTokens: number };
  perDay: CostDay[];
  perModel: ModelRow[];
  perPurpose: PurposeRow[];
  perRepository: RepositoryRow[];
  perSource: SourceRow[];
  perRun: CostRun[];
  runsTotal: number;
  runsPage: PageView;
  efficiency: Efficiency;
  today: { used: number; limit: number };
}

export const PERIODS = [7, 30, 90, 365];

/** The section being read: the last one whose top has passed the line, the first before any has. */
export const activeSection = (tops: number[], line: number) => tops.reduce((last, top, index) => (top <= line ? index : last), 0);

/** One stored price, as GET /api/llm/prices gives it. */
export interface StoredPrice {
  id: string;
  provider: string;
  model: string;
  inputPer1M: number;
  cachedPer1M: number | null;
  outputPer1M: number;
  validFrom: string;
  source: string | null;
}

/** The models that used tokens in the period and have no price, from the table or the provider profile; the biggest first. */
export const unpricedModels = <T extends Pick<ModelRow, "tokens" | "price">>(perModel: T[]) => perModel.filter((m) => !m.price).sort((a, b) => b.tokens - a.tokens);

export interface CostFilters {
  days: number;
  repositoryId?: string;
  model?: string;
  outcome?: string;
}

/** The filters to open the Cost tab with: the ones last chosen in this tab. The repository is shared with the Runs list. */
export const savedFilters = (saved: string | null, repository: string | null): CostFilters => {
  const kept: Partial<CostFilters> = JSON.parse(saved ?? "{}");
  return { days: PERIODS.find((days) => days === kept.days) ?? 30, repositoryId: repository || undefined, model: kept.model, outcome: kept.outcome };
};

/**
 * The read for a period and its filters. Values go in as they are: the relay passes only plain ones.
 * The period starts at midnight UTC, so the path is the same all day: a path that moved with the clock made the page read again on every render.
 */
export const summaryPath = ({ days, repositoryId, model, outcome }: CostFilters, now = Date.now(), runs?: RunsPage) => {
  const today = Math.floor(now / 86_400_000) * 86_400_000;
  const query = [`from=${new Date(today - (days - 1) * 86_400_000).toISOString()}`];
  if (repositoryId) query.push(`repositoryId=${repositoryId}`);
  if (model) query.push(`model=${model}`);
  if (outcome) query.push(`outcome=${outcome}`);
  if (runs) query.push(`sort=${runs.sort}`, `descending=${runs.descending}`, `page=${runs.page}`, `size=${runs.size}`);
  return `/api/llm/usage/summary?${query.join("&")}`;
};

export const tokenText = (tokens: number) => tokens.toLocaleString("en-US");
export const compact = (tokens: number) =>
  tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);

/** A share as a whole percent; "–" when there was nothing to divide, "<1%" rather than a 0 that says none. */
export const percent = (share: number | null) =>
  share === null ? "–" : share > 0 && share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`;

export const dollars = (amount: number | null) => (amount === null ? "–" : amount > 0 && amount < 0.01 ? "<$0.01" : `$${amount.toFixed(2)}`);

const CHIPS: Record<RunOutcome, { label: string; tone: Tone }> = {
  merged_as_written: { label: "Merged as written", tone: "ok" },
  merged_changed: { label: "Merged after changes", tone: "warn" },
  pr_open: { label: "Pull request open", tone: "accent" },
  in_progress: { label: "Still running", tone: "accent" },
  no_merged_change: { label: "No merged change", tone: "muted" },
};
export const outcomeChip = (outcome: RunOutcome) => CHIPS[outcome];
export const OUTCOMES = (Object.keys(CHIPS) as RunOutcome[]).map((outcome): [RunOutcome, string] => [outcome, CHIPS[outcome].label]);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayLabel = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`;

/** The last `count` UTC days ending today, a day with no calls as zero, so a quiet day shows as a gap and not as a missing bar. */
export const chartDays = (perDay: CostDay[], count: number, now = Date.now()) => {
  const known = new Map(perDay.map((day) => [day.day, day]));
  return Array.from({ length: count }, (_, i) => {
    const day = new Date(now - (count - 1 - i) * 86_400_000).toISOString().slice(0, 10);
    const found = known.get(day);
    return { day, label: dayLabel(day), tokens: found?.tokens ?? 0, calls: found?.calls ?? 0, byGroup: found?.byGroup ?? { plan: 0, change: 0, other: 0 }, byModel: found?.byModel ?? [] };
  });
};

export type Split = "purpose" | "model";
export interface Segment {
  key: string;
  label: string;
  tokens: number;
  /** Which of the chart's colours; four at most, so the legend stays readable. */
  colour: number;
}
const MODEL_COLOURS = 3;

/** A day's bar in parts: by what the tokens were for, or by model (the biggest three, the rest together). */
export const segmentsOf = (day: ReturnType<typeof chartDays>[number], split: Split, modelOrder: string[]): Segment[] => {
  const parts: Segment[] =
    split === "purpose"
      ? [
          { key: "plan", label: "Plan", tokens: day.byGroup.plan, colour: 0 },
          { key: "change", label: "Change", tokens: day.byGroup.change, colour: 1 },
          { key: "setup", label: "Environment setup", tokens: day.byGroup.setup ?? 0, colour: 2 },
          { key: "other", label: "Other", tokens: day.byGroup.other, colour: 3 },
        ]
      : modelParts(day, modelOrder);
  return parts.filter((part) => part.tokens > 0);
};

const modelParts = (day: ReturnType<typeof chartDays>[number], modelOrder: string[]): Segment[] => {
  const top = modelOrder.slice(0, MODEL_COLOURS);
  const parts = top.map((model, colour) => ({ key: model, label: model.replace(/^[^/]+\//, ""), tokens: day.byModel.find((m) => m.model === model)?.tokens ?? 0, colour }));
  const rest = day.byModel.filter((m) => !top.includes(m.model)).reduce((sum, m) => sum + m.tokens, 0);
  return [...parts, { key: "other-models", label: "Other models", tokens: rest, colour: MODEL_COLOURS }];
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** What a bar's tooltip says: the day, its total and calls, and each part with its share of that day. */
export const tooltipOf = (day: ReturnType<typeof chartDays>[number], split: Split, modelOrder: string[]) => ({
  title: `${WEEKDAYS[new Date(`${day.day}T00:00:00Z`).getUTCDay()]}, ${day.label}`,
  total: day.tokens,
  calls: day.calls,
  rows: segmentsOf(day, split, modelOrder).map((part) => ({ ...part, share: part.tokens / day.tokens })),
});

/** Which side of its bar a tooltip opens on: right for the left half of the chart, left for the right half, so it stays inside and never covers the chart's title. */
export const tipSide = (index: number, count: number): "start" | "end" => (index < count / 2 ? "start" : "end");

/** The legend of a split: the parts present anywhere in the chart, in the chart's order. */
export const legendOf = (days: ReturnType<typeof chartDays>, split: Split, modelOrder: string[]) => {
  const seen = new Map<string, Segment>();
  for (const day of days) for (const part of segmentsOf(day, split, modelOrder)) seen.set(part.key, part);
  return [...seen.values()].sort((a, b) => a.colour - b.colour);
};

/** The tallest bar's height in tokens. The daily limit is drawn only once a day passes half of it: before that the line sits far off the chart and squeezes every bar flat. */
export const chartScale = (days: Array<{ tokens: number }>, limit: number) => {
  const tallest = Math.max(0, ...days.map((day) => day.tokens));
  const drawn = limit > 0 && tallest >= limit / 2;
  return { max: Math.max(1, drawn ? limit : tallest), limitDrawn: drawn };
};

export type SortKey = "createdAt" | "title" | "planTokens" | "changeTokens" | "roundTokens" | "tokens";
/** The page of the runs table asked of the server, which sorts every run of the period before it cuts. */
export interface RunsPage {
  sort: SortKey;
  descending: boolean;
  page: number;
  size: number;
}
/** How many runs ended each way, over every run of the period (the list below is one page of them). */
export const outcomeCounts = (summary: { perRepository: Array<Pick<RepositoryRow, "mergedAsWritten" | "mergedChanged" | "noMergedChange">> }) => ({
  asWritten: summary.perRepository.reduce((sum, r) => sum + r.mergedAsWritten, 0),
  changed: summary.perRepository.reduce((sum, r) => sum + r.mergedChanged, 0),
  none: summary.perRepository.reduce((sum, r) => sum + r.noMergedChange, 0),
});
