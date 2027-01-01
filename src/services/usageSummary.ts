// What the web page's Cost tab reads: tokens (and dollars where a price is set) by day, model, purpose, repository and run.
// Read-only. `summarize` is pure so its arithmetic is tested without a database; `usageSummary` only fetches rows for it.
import prisma from "../db";
import { getProviderRegistry, ModelPrice } from "./llm/registry";
import { getTrackerAdapterForSystem } from "../integrations/trackerRegistry";
import { withOutcomes } from "./runView";
import { pageOf } from "./paging";
import { keeper } from "../utils/keep";
import { Step, STEPS } from "../prompts";
import { agentForRun, ChosenModel, chosenWith, stepModels } from "../utils/agentConfig";

export const MAX_RANGE_DAYS = 366;
export const MAX_RUNS_LISTED = 200;
export const RUN_SORTS = ["createdAt", "title", "planTokens", "changeTokens", "roundTokens", "tokens"] as const;

/** Which page of the runs table to send; without one, the newest `MAX_RUNS_LISTED`. */
export interface RunsPage {
  sort?: (typeof RUN_SORTS)[number];
  descending?: boolean;
  page?: number;
  size?: number;
}
const ENDED = ["COMPLETED", "BLOCKED", "FAILED", "CANCELED"];
const EVENT_TYPES = ["PLAN_SUBMITTED", "GRAPH_ATTEMPT_STARTED", "GRAPH_DIFF_REVIEW_FAILED"];

export interface UsageRow {
  provider: string;
  model: string;
  /** The prompt's version, such as "agent.v7"; "task" for the task pipeline. */
  purpose: string;
  executionId: string | null;
  inputTokens: number;
  outputTokens: number;
  /** Part of inputTokens, read from the prompt cache. */
  cachedInputTokens: number;
  /** Part of outputTokens, spent on reasoning. */
  reasoningTokens: number;
  createdAt: Date;
}

export interface RunInfo {
  id: string;
  parentExecutionId: string | null;
  repositoryId: string;
  repository: string;
  /** The tracker its ticket came from, by the name people know it by. */
  source: string;
  title: string;
  status: string;
  createdAt: Date;
  outcome: { state: string; mergedAsWritten: boolean | null } | null;
}

export interface RunEvent {
  executionId: string;
  type: string;
  payload: unknown;
  createdAt: Date;
}

export type RunOutcome = "merged_as_written" | "merged_changed" | "pr_open" | "in_progress" | "no_merged_change";
export const OUTCOMES: RunOutcome[] = ["merged_as_written", "merged_changed", "pr_open", "in_progress", "no_merged_change"];

// Groups by what the prompt's name says, never by the model: an unknown name is "other".
const PLAN_PROMPTS = new Set<string>(STEPS.plan);
const CHANGE_PROMPTS = new Set<string>([...STEPS.code, ...STEPS.review]);
const SETUP_PROMPTS = new Set(["discover"]);
export const promptName = (purpose: string) => purpose.replace(/\.v\d+$/, "");
export const purposeGroup = (purpose: string): "plan" | "change" | "setup" | "other" => {
  const name = promptName(purpose);
  return PLAN_PROMPTS.has(name) ? "plan" : CHANGE_PROMPTS.has(name) ? "change" : SETUP_PROMPTS.has(name) ? "setup" : "other";
};

const tokensOf = (row: Pick<UsageRow, "inputTokens" | "outputTokens">) => row.inputTokens + row.outputTokens;

/** The price of a model's tokens at a date; without a date, today's. */
export type PriceOf = (provider: string, model: string, at?: Date) => ModelPrice | undefined;

interface StoredPrice {
  provider: string;
  model: string;
  inputPer1M: number;
  cachedPer1M: number | null;
  outputPer1M: number;
  validFrom: Date;
}

/** The price in force at a date: the newest stored one that started on or before it, else the provider profile's `prices` (a call from before every stored price falls back too). */
export const priceLookup = (stored: StoredPrice[], fallback: PriceOf): PriceOf => {
  const byModel = groupBy(stored, (price) => `${price.provider}\u0000${price.model}`);
  for (const list of byModel.values()) list.sort((a, b) => b.validFrom.getTime() - a.validFrom.getTime());
  return (provider, model, at = new Date()) => {
    const found = byModel.get(`${provider}\u0000${model}`)?.find((price) => price.validFrom <= at);
    if (!found) return fallback(provider, model, at);
    return { inputPer1M: found.inputPer1M, outputPer1M: found.outputPer1M, ...(found.cachedPer1M !== null && { cachedPer1M: found.cachedPer1M }) };
  };
};

/** Cached input is part of the input, and reasoning part of the output: neither is added again. Without a cached price, cached input is billed as input. */
export const costOf = (row: Pick<UsageRow, "inputTokens" | "cachedInputTokens" | "outputTokens">, price: ModelPrice | undefined): number | null =>
  price
    ? ((row.inputTokens - row.cachedInputTokens) * price.inputPer1M +
        row.cachedInputTokens * (price.cachedPer1M ?? price.inputPer1M) +
        row.outputTokens * price.outputPer1M) /
      1_000_000
    : null;

// Map.groupBy needs a newer Node than the images pin.
const groupBy = <T, K>(list: T[], key: (item: T) => K) => {
  const groups = new Map<K, T[]>();
  for (const item of list) {
    const k = key(item);
    const bucket = groups.get(k);
    if (bucket) bucket.push(item);
    else groups.set(k, [item]);
  }
  return groups;
};

const share = (part: number, whole: number) => (whole > 0 ? part / whole : null);
const day = (date: Date) => date.toISOString().slice(0, 10);

/** Sums for any set of rows: the same shape in the totals, a model's line and a run's. */
const tally = (rows: UsageRow[], priceOf: PriceOf) => {
  let cost: number | null = null;
  let unpricedTokens = 0;
  const sums = { calls: rows.length, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
  for (const row of rows) {
    sums.inputTokens += row.inputTokens;
    sums.cachedInputTokens += row.cachedInputTokens;
    sums.outputTokens += row.outputTokens;
    sums.reasoningTokens += row.reasoningTokens;
    const priced = costOf(row, priceOf(row.provider, row.model, row.createdAt));
    if (priced === null) unpricedTokens += tokensOf(row);
    else cost = (cost ?? 0) + priced;
  }
  return { ...sums, tokens: sums.inputTokens + sums.outputTokens, cost, unpricedTokens };
};

const outcomeOf = (run: RunInfo): RunOutcome => {
  const state = run.outcome?.state;
  if (state === "MERGED") return run.outcome?.mergedAsWritten === true ? "merged_as_written" : "merged_changed";
  if (state === "OPEN") return "pr_open";
  return ENDED.includes(run.status) ? "no_merged_change" : "in_progress";
};

const issueText = (issue: unknown) => (typeof issue === "string" ? issue : JSON.stringify(issue) ?? "").slice(0, 300);

/**
 * Attempts and plan versions are not recorded on a call, so a call belongs to the window its time falls in:
 * a plan call to the first plan version submitted after it, a change call to the latest attempt started before it.
 * Where two windows touch, a call can land in the neighbour; the page says the split is approximate.
 */
const windows = (calls: UsageRow[], events: RunEvent[]) => {
  const planCalls = calls.filter((row) => purposeGroup(row.purpose) === "plan");
  const changeCalls = calls.filter((row) => purposeGroup(row.purpose) === "change");
  const submitted = events.filter((event) => event.type === "PLAN_SUBMITTED").sort((a, b) => +a.createdAt - +b.createdAt);
  const planVersions = submitted.map((event, index) => ({
    version: index + 1,
    tokens: planCalls
      .filter((row) => row.createdAt <= event.createdAt && (index === 0 || row.createdAt > submitted[index - 1].createdAt))
      .reduce((sum, row) => sum + tokensOf(row), 0),
  }));
  const started = events.filter((event) => event.type === "GRAPH_ATTEMPT_STARTED").sort((a, b) => +a.createdAt - +b.createdAt);
  const attempts = started.map((event, index) => {
    const { attemptId } = (event.payload ?? {}) as { attemptId?: string };
    const next = started[index + 1];
    const failed = events.find((other) => other.type === "GRAPH_DIFF_REVIEW_FAILED" && (other.payload as { attemptId?: string })?.attemptId === attemptId);
    const issues = ((failed?.payload as { issues?: unknown[] } | undefined)?.issues ?? []).slice(0, 3).map(issueText);
    return {
      number: index + 1,
      tokens: changeCalls
        .filter((row) => row.createdAt >= event.createdAt && (!next || row.createdAt < next.createdAt))
        .reduce((sum, row) => sum + tokensOf(row), 0),
      rejected: !!failed,
      issues,
    };
  });
  return { planVersions, attempts };
};

export interface SummaryInput {
  rows: UsageRow[];
  runs: RunInfo[];
  events: RunEvent[];
  priceOf: PriceOf;
  outcome?: RunOutcome;
  runsPage?: RunsPage;
}

/** Sorted over every run of the period before the page is cut, so the biggest run is found wherever it is. */
export const pageRuns = <T extends { title: string; createdAt: Date; planTokens: number; changeTokens: number; roundTokens: number; tokens: number }>(
  runs: T[],
  { sort = "createdAt", descending = true, page = 1, size = MAX_RUNS_LISTED }: RunsPage = {},
) => {
  const sorted = [...runs].sort((a, b) => {
    const order = sort === "title" ? a.title.localeCompare(b.title) : sort === "createdAt" ? +a.createdAt - +b.createdAt : a[sort] - b[sort];
    return descending ? -order : order;
  });
  return pageOf(sorted, page, size);
};

/** The prices dollars are worked out from: the stored ones, else the provider profiles'. */
interface PurposeUsage extends ChosenModel {
  purpose: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/**
 * Which model did each step of a run and what that cost (null without a price), and the one the step would use now: the run's own
 * (`chosen`) or the project's. What belongs to no step, such as proposing an environment, comes last, as "setup".
 */
export const modelsOfRun = (run: { models: unknown }, agent: { provider: string | null; model: string | null; config: unknown } | undefined, rows: PurposeUsage[], priceOf: PriceOf) => {
  const now = agent && stepModels(agentForRun(agent, run.models).config);
  const main = agent?.provider && agent.model ? { provider: agent.provider, model: agent.model } : null;
  const steps = Object.keys(STEPS) as Step[];
  const stepOf = (purpose: string) => steps.find((step) => (STEPS[step] as readonly string[]).includes(promptName(purpose))) ?? "setup";
  const usedIn = (step: string) => {
    const used = new Map<string, ChosenModel & { tokens: number; cost: number | null }>();
    for (const row of rows.filter(({ purpose }) => stepOf(purpose) === step)) {
      const key = `${row.provider}/${row.model}`;
      const sum = used.get(key) ?? { provider: row.provider, model: row.model, tokens: 0, cost: 0 };
      const cost = costOf(row, priceOf(row.provider, row.model));
      used.set(key, { ...sum, tokens: sum.tokens + row.inputTokens + row.outputTokens, cost: sum.cost === null || cost === null ? null : sum.cost + cost });
    }
    return [...used.values()];
  };
  const own = chosenWith(run.models, undefined);
  const setup = usedIn("setup");
  return [
    ...steps.map((step) => ({ step, now: now?.[step] ?? main, chosen: own[step] ?? null, used: usedIn(step) })),
    ...(setup.length ? [{ step: "setup", now: null, chosen: null, used: setup }] : []),
  ];
};

export const currentPrices = async () => {
  const registry = getProviderRegistry();
  return priceLookup(await prisma.modelPrice.findMany(), (provider, model) => registry.priceOf(provider, model));
};

export const summarize = ({ rows, runs, events, priceOf, outcome, runsPage }: SummaryInput) => {
  const runById = new Map(runs.map((run) => [run.id, run]));
  const rootOf = (executionId: string) => {
    const run = runById.get(executionId);
    return run ? (run.parentExecutionId ?? run.id) : undefined;
  };
  const outcomes = new Map(runs.filter((run) => !run.parentExecutionId).map((run) => [run.id, outcomeOf(run)]));
  // A filter on how a run ended keeps only the runs that ended so; calls with no execution have no outcome.
  const kept = outcome ? rows.filter((row) => row.executionId && outcomes.get(rootOf(row.executionId) ?? "") === outcome) : rows;

  const total = tally(kept, priceOf);
  const unattributed = kept.filter((row) => !row.executionId || !rootOf(row.executionId));

  const perDay = [...groupBy(kept, (row) => day(row.createdAt))]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, list]) => {
      const t = tally(list, priceOf);
      return {
        day: date,
        ...t,
        byGroup: { plan: 0, change: 0, setup: 0, other: 0, ...Object.fromEntries([...groupBy(list, (row) => purposeGroup(row.purpose))].map(([g, l]) => [g, l.reduce((s, r) => s + tokensOf(r), 0)])) },
        byModel: [...groupBy(list, (row) => `${row.provider}/${row.model}`)].map(([key, l]) => ({ model: key, tokens: l.reduce((s, r) => s + tokensOf(r), 0) })),
      };
    });

  const perModel = [...groupBy(kept, (row) => `${row.provider}\u0000${row.model}`)]
    .map(([, list]) => {
      const { provider, model } = list[0];
      const t = tally(list, priceOf);
      return { provider, model, ...t, avgTokensPerCall: t.tokens / t.calls, share: share(t.tokens, total.tokens), price: priceOf(provider, model) ?? null };
    })
    .sort((a, b) => b.tokens - a.tokens);

  const perPurpose = [...groupBy(kept, (row) => promptName(row.purpose))]
    .map(([name, list]) => {
      const t = tally(list, priceOf);
      return { purpose: name, group: purposeGroup(name), calls: t.calls, tokens: t.tokens, share: share(t.tokens, total.tokens), cost: t.cost };
    })
    .sort((a, b) => b.tokens - a.tokens);

  const byRoot = groupBy(
    kept.filter((row) => row.executionId && rootOf(row.executionId)),
    (row) => rootOf(row.executionId as string) as string,
  );
  const perRun = [...byRoot]
    .map(([rootId, list]) => {
      const run = runById.get(rootId) as RunInfo;
      const own = list.filter((row) => row.executionId === rootId);
      const rounds = list.filter((row) => row.executionId !== rootId);
      const groupTokens = (group: string) => own.filter((row) => purposeGroup(row.purpose) === group).reduce((sum, row) => sum + tokensOf(row), 0);
      const t = tally(list, priceOf);
      const { planVersions, attempts } = windows(own, events.filter((event) => event.executionId === rootId));
      return {
        id: rootId,
        title: run.title,
        repositoryId: run.repositoryId,
        repository: run.repository,
        source: run.source,
        createdAt: run.createdAt,
        status: run.status,
        outcome: outcomes.get(rootId) as RunOutcome,
        models: [...new Set(list.map((row) => row.model))],
        ...t,
        planTokens: groupTokens("plan"),
        changeTokens: groupTokens("change"),
        setupTokens: groupTokens("setup"),
        otherTokens: groupTokens("other"),
        roundTokens: rounds.reduce((sum, row) => sum + tokensOf(row), 0),
        planVersions,
        attempts,
      };
    })
    .sort((a, b) => +b.createdAt - +a.createdAt);

  const { rows: listed, ...runsView } = pageRuns(perRun, runsPage);

  const merged = perRun.filter((run) => run.outcome === "merged_as_written" || run.outcome === "merged_changed");
  const asWritten = perRun.filter((run) => run.outcome === "merged_as_written");
  const finished = perRun.filter((run) => run.outcome === "no_merged_change" || merged.includes(run));
  const sumTokens = (list: { tokens: number }[]) => list.reduce((sum, run) => sum + run.tokens, 0);
  const withRounds = perRun.filter((run) => run.roundTokens > 0);
  const attempted = perRun.filter((run) => run.attempts.length > 0);

  const perRepository = [...groupBy(perRun, (run) => run.repositoryId)]
    .map(([repositoryId, list]) => {
      const mergedHere = list.filter((run) => run.outcome === "merged_as_written" || run.outcome === "merged_changed");
      return {
        repositoryId,
        repository: list[0].repository,
        runs: list.length,
        mergedAsWritten: list.filter((run) => run.outcome === "merged_as_written").length,
        mergedChanged: list.filter((run) => run.outcome === "merged_changed").length,
        noMergedChange: list.filter((run) => run.outcome === "no_merged_change").length,
        tokens: sumTokens(list),
        tokensPerMergedChange: mergedHere.length ? sumTokens(mergedHere) / mergedHere.length : null,
      };
    })
    .sort((a, b) => b.tokens - a.tokens);

  // By tracker and repository: a run does not record its connection, so two sources of one tracker in a repository share a row.
  const perSource = [...groupBy(perRun, (run) => `${run.source}\u0000${run.repositoryId}`).values()]
    .map((list) => {
      const count = (outcome: RunOutcome) => list.filter((run) => run.outcome === outcome).length;
      const costs = list.flatMap((run) => (run.cost === null ? [] : [run.cost]));
      return {
        source: list[0].source,
        repositoryId: list[0].repositoryId,
        repository: list[0].repository,
        runs: list.length,
        mergedAsWritten: count("merged_as_written"),
        mergedChanged: count("merged_changed"),
        open: count("pr_open"),
        inProgress: count("in_progress"),
        noMergedChange: count("no_merged_change"),
        tokens: sumTokens(list),
        cost: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) : null,
      };
    })
    .sort((a, b) => b.tokens - a.tokens);

  return {
    totals: { ...total, unattributedTokens: unattributed.reduce((sum, row) => sum + tokensOf(row), 0) },
    perDay,
    perModel,
    perPurpose,
    perRepository,
    perSource,
    // One page of the runs: a period holds thousands on a database that also ran benchmarks. Every figure above and below counts all of them.
    perRun: listed,
    runsPage: runsView,
    runsTotal: perRun.length,
    efficiency: {
      runs: perRun.length,
      tokensPerMergedAsWritten: asWritten.length ? sumTokens(asWritten) / asWritten.length : null,
      tokensPerMerged: merged.length ? sumTokens(merged) / merged.length : null,
      // Of the tokens of runs that have ended: how many bought no merged change.
      noMergedChangeShare: share(sumTokens(finished.filter((run) => run.outcome === "no_merged_change")), sumTokens(finished)),
      attemptsPerRun: attempted.length ? attempted.reduce((sum, run) => sum + run.attempts.length, 0) / attempted.length : null,
      cacheHitRate: share(total.cachedInputTokens, total.inputTokens),
      reasoningShare: share(total.reasoningTokens, total.outputTokens),
      planningShare: share(perRun.reduce((sum, run) => sum + run.planTokens, 0), sumTokens(perRun)),
      // Rounds against the first change of the runs that had rounds.
      roundsVsFirstChange: share(withRounds.reduce((sum, run) => sum + run.roundTokens, 0), withRounds.reduce((sum, run) => sum + run.tokens - run.roundTokens, 0)),
    },
  };
};

export interface SummaryQuery {
  from: Date;
  to: Date;
  repositoryId?: string;
  model?: string;
  outcome?: RunOutcome;
  runsPage?: RunsPage;
}

// Every run of the period: the page asked for is cut from it afterwards.
const computeSummary = async (query: SummaryQuery) => {
  const repositoryExecutions = query.repositoryId
    ? (await prisma.execution.findMany({ where: { repositoryId: query.repositoryId }, select: { id: true } })).map((execution) => execution.id)
    : undefined;
  const rows: UsageRow[] = await prisma.llmUsage.findMany({
    where: {
      createdAt: { gte: query.from, lt: query.to },
      ...(query.model ? { model: query.model } : {}),
      ...(repositoryExecutions ? { executionId: { in: repositoryExecutions } } : {}),
    },
    select: { provider: true, model: true, purpose: true, executionId: true, inputTokens: true, outputTokens: true, cachedInputTokens: true, reasoningTokens: true, createdAt: true },
  });

  const select = { id: true, parentExecutionId: true, repositoryId: true, status: true, createdAt: true, ticketTitle: true, workItem: { select: { title: true, externalSystem: true } }, repository: { select: { owner: true, name: true } }, artifacts: { where: { type: "PULL_REQUEST" }, select: { id: true }, take: 1 } } as const;
  const ids = [...new Set(rows.flatMap((row) => (row.executionId ? [row.executionId] : [])))];
  const found = await prisma.execution.findMany({ where: { id: { in: ids } }, select });
  // A round's root may have no calls in the range; its outcome and ticket are still needed.
  const missingRoots = [...new Set(found.flatMap((run) => (run.parentExecutionId && !ids.includes(run.parentExecutionId) ? [run.parentExecutionId] : [])))];
  const roots = missingRoots.length ? await prisma.execution.findMany({ where: { id: { in: missingRoots } }, select }) : [];
  const runs: RunInfo[] = (await withOutcomes([...found, ...roots])).map((run) => ({
    id: run.id,
    parentExecutionId: run.parentExecutionId,
    repositoryId: run.repositoryId,
    repository: `${run.repository.owner}/${run.repository.name}`,
    source: getTrackerAdapterForSystem(run.workItem.externalSystem)?.setup.name ?? run.workItem.externalSystem,
    title: run.ticketTitle ?? run.workItem.title,
    status: run.status,
    createdAt: run.createdAt,
    // An outcome is recorded only once the pull request is merged or closed: until then it is open.
    outcome: run.outcome ?? (run.artifacts.length ? { state: "OPEN", mergedAsWritten: null } : null),
  }));

  const events = await prisma.executionEvent.findMany({
    where: { executionId: { in: runs.filter((run) => !run.parentExecutionId).map((run) => run.id) }, type: { in: EVENT_TYPES } },
    select: { executionId: true, type: true, payload: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });

  const priceOf = await currentPrices();
  return { range: { from: query.from, to: query.to }, ...summarize({ rows, runs, events, priceOf, outcome: query.outcome, runsPage: { size: Number.MAX_SAFE_INTEGER } }) };
};

// Turning a page or sorting asks for the same figures again, which cost 1.5 s to add up from 82,000 calls (2026-12-14).
export const keptSummaries = keeper<Awaited<ReturnType<typeof computeSummary>>>(60_000);

/** `key` names what was asked, not the moment: the period ends "now" on every request. */
export const usageSummary = async (query: SummaryQuery, key: string) => {
  const summary = await keptSummaries.get(key, () => computeSummary(query));
  const { rows, ...runsPage } = pageRuns(summary.perRun, query.runsPage);
  return { ...summary, perRun: rows, runsPage };
};
