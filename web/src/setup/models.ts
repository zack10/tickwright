import type { Project, Setting } from "../shared/allowance";
import type { RunModels } from "../shared/api";

/** The steps a model can be chosen for, in the order a run does them. */
export const STEP_NAMES = { plan: "Planning", code: "Coding", review: "Review" } as const;
export type Step = keyof typeof STEP_NAMES;
export const STEPS = Object.keys(STEP_NAMES) as Step[];
export type Chosen = { provider: string; model: string };

/** One provider's models for the project's key, and the dollars each step of its usual run would cost on them. */
export interface Offer {
  models: string[];
  costs: Record<string, Record<Step, number | null>>;
}
export type Offers = Record<string, Offer>;
/** What the form holds: "" is no main model yet, or for a step the main model. */
export type Draft = Record<"main" | Step, string>;

// A provider's key has no slash; a model's name can.
export const idOf = (chosen: Chosen | null) => (chosen ? `${chosen.provider}/${chosen.model}` : "");
export const chosenOf = (id: string): Chosen | null => (id ? { provider: id.slice(0, id.indexOf("/")), model: id.slice(id.indexOf("/") + 1) } : null);

const mainOf = ({ provider, model }: Project): Chosen | null => (provider && model ? { provider, model } : null);
export const draftOf = (project: Project): Draft => ({ main: idOf(mainOf(project)), plan: idOf(project.steps.plan), code: idOf(project.steps.code), review: idOf(project.steps.review) });

/** The providers whose models the form lists at once: those with a stored key, and those in use on the server's key. */
export const providersOf = (project: Project) =>
  [...new Set([...project.keys, ...[mainOf(project), ...Object.values(project.steps)].flatMap((chosen) => (chosen ? [chosen.provider] : []))])];

export const providerLabel = (providers: Setting["providers"], key: string | null) => providers.find((item) => item.key === key)?.label ?? key ?? "";

/**
 * The list to choose from, by provider. `rest` is what a list should not open with: a provider also returns models
 * that cannot code, and a known price is the one sign of a useful one that holds for every provider. A search leaves nothing out.
 * What is chosen now stays in the list, also when its provider did not answer.
 */
export const groupsOf = (offers: Offers, value: string, providers: Setting["providers"], query = "") => {
  const chosen = chosenOf(value);
  const words = query.trim().toLowerCase();
  const used = new Set([...Object.keys(offers), ...(chosen ? [chosen.provider] : [])]);
  // In the server's order, which is the same in every list; one it no longer knows comes last.
  const ordered = [...providers.map(({ key }) => key).filter((key) => used.has(key)), ...used];
  return [...new Set(ordered)].flatMap((provider) => {
    const { models, costs } = offers[provider] ?? { models: [], costs: {} };
    const name = providerLabel(providers, provider);
    const all = chosen?.provider === provider && !models.includes(chosen.model) ? [chosen.model, ...models] : models;
    const found = all.filter((model) => `${name} ${model}`.toLowerCase().includes(words));
    const known = found.filter((model) => costs[model] || idOf({ provider, model }) === value);
    const first = words || !Object.keys(costs).length ? found : known;
    const ids = (list: string[]) => list.map((model) => idOf({ provider, model }));
    return found.length ? [{ provider, name, count: all.length, first: ids(first), rest: ids(found.filter((model) => !first.includes(model))) }] : [];
  });
};

/** The dollars of one step of a usual run; null when no run got to it or its provider did not answer, undefined when the model has no known price. */
export const stepCost = (offers: Offers, draft: Draft, step: Step): number | null | undefined => {
  const chosen = chosenOf(draft[step] || draft.main);
  const offer = chosen && offers[chosen.provider];
  return offer ? offer.costs[chosen.model]?.[step] : null;
};

/** The dollars of these steps of a usual run; null while a part of it is not known, as a sum without it would look cheaper than it is. */
export const runCost = (offers: Offers, draft: Draft, steps: Step[] = STEPS) => {
  const parts = steps.map((step) => stepCost(offers, draft, step));
  return parts.every((part): part is number => typeof part === "number") ? parts.reduce((total, part) => total + part, 0) : null;
};

/** What one run uses: its own model for a step, else what the project uses for it. */
export const runDraft = (project: Draft, own: RunModels): Draft => ({
  main: project.main,
  ...(Object.fromEntries(STEPS.map((step) => [step, idOf(own[step] ?? null) || project[step] || project.main])) as Record<Step, string>),
});

/** What a decision sends: only the steps it is about, and nothing when the choice is the run's already. */
export const changedModels = (before: RunModels, now: RunModels, steps: Step[]): RunModels | undefined => {
  const changed = steps.filter((step) => idOf(before[step] ?? null) !== idOf(now[step] ?? null));
  return changed.length ? Object.fromEntries(changed.map((step) => [step, now[step] ?? null])) : undefined;
};
