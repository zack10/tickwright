import { z } from "zod";

// The kinds of task a ticket can be (Phase 6). Only recorded so far: nothing in the run reads them yet.
// The words are the benchmark's (scenario.json "type"), so an eval and a run name a type the same way; people read them as they are.
export const TASK_TYPES = ["bug fix", "feature", "refactor", "upgrade", "tests or docs"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** A ticket source's `taskTypes` setting: the labels that mark each type. */
export type TaskTypeLabels = Partial<Record<TaskType, string[]>>;

/** The setting as stored on a ticket source's connection and accepted by the API. */
export const taskTypeLabelsSchema = z
  .record(z.enum(TASK_TYPES), z.array(z.string().trim().min(1).max(50)).max(20))
  .refine((typeLabels) => !repeatedLabel(typeLabels), { message: "a label can mark one task type only" });

/** The setting as the setup page sends it: each type's labels separated by commas, as approvers are. */
export const typedLabelsSchema = z.record(z.enum(TASK_TYPES), z.string().max(500));

/** The page's answer as the stored setting; a type with no label is left out. */
export const parseTaskTypeLabels = (typed: Partial<Record<TaskType, string>>): TaskTypeLabels =>
  Object.fromEntries(
    Object.entries(typed)
      .map(([type, labels]) => [type, (labels ?? "").split(",").map((label) => label.trim()).filter(Boolean)] as const)
      .filter(([, labels]) => labels.length),
  );

/** The stored setting as the page shows it to be changed. */
export const typedLabels = (typeLabels: unknown): Partial<Record<TaskType, string>> => {
  const parsed = taskTypeLabelsSchema.safeParse(typeLabels ?? {});
  return parsed.success ? Object.fromEntries(Object.entries(parsed.data).map(([type, labels]) => [type, (labels ?? []).join(",")])) : {};
};

export const isTaskType =(value: unknown): value is TaskType => TASK_TYPES.includes(value as TaskType);

/** A label listed under two types, if any: one label cannot say two things. Case is ignored, as trackers' labels are matched. */
export const repeatedLabel = (typeLabels: TaskTypeLabels) => {
  const seen = new Set<string>();
  for (const labels of Object.values(typeLabels))
    for (const label of new Set((labels ?? []).map((name) => name.toLowerCase()))) {
      if (seen.has(label)) return label;
      seen.add(label);
    }
  return undefined;
};

/**
 * The type a ticket's labels give it, or null: no label names a type, or its labels name two
 * (unsure means today's behaviour). `labels` is the work item's, each with a `name`, as every tracker stores them.
 */
export const taskTypeOf = (labels: unknown, typeLabels: unknown): TaskType | null => {
  if (!Array.isArray(labels) || !typeLabels || typeof typeLabels !== "object") return null;
  const names = new Set(labels.map((label) => String((label as { name?: unknown })?.name ?? "").trim().toLowerCase()).filter(Boolean));
  const found = Object.entries(typeLabels as Record<string, unknown>).filter(
    ([type, wanted]) => isTaskType(type) && Array.isArray(wanted) && wanted.some((label) => names.has(String(label).trim().toLowerCase())),
  );
  return found.length === 1 ? (found[0][0] as TaskType) : null;
};

/** The line the pull request and the plan on the ticket give the type, after a blank line; none when no label set it. */
export const describeTaskType = (taskType: string | null | undefined) => (taskType ? `\n\n**Task type:** ${taskType} (from the ticket's label)` : "");
