import { z } from "zod";

// The kinds of task a ticket can be (Phase 6): a label sets one, else the plan proposes one and the person approves it.
// The words are the benchmark's (scenario.json "type"), so an eval and a run name a type the same way; people read them as they are.
export const TASK_TYPES = ["bug fix", "feature", "refactor", "upgrade", "tests or docs"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** What a type changes in a run. Data, not code paths: the gates and the prompts read this and nothing else knows a type by name. */
export interface TaskTypeRules {
  /** How the planner tells the type from the others. */
  meaning: string;
  /** What the agent works towards and the reviewer judges by. */
  doneMeans: string;
  /** Code may change only after a new test failed (the reproduction gate). */
  failingTestFirst: boolean;
  /** finish(done) waits for a changed test file, or the reason no test can show the change. */
  needsNewTest: boolean;
  /** Files other than tests may change only when the approved plan names them. */
  plannedFilesOnly: boolean;
  /**
   * Tests of what the code does today pass on it before it may change (limitation 19): of 61 benchmark refactors 56 wrote
   * a test first and none had passed on the old code. Only where every result must stay: a feature recorded as "today's
   * behaviour" the error its ticket asks to remove, and the right change then failed it (go/07, 3 attempts instead of 1.7).
   */
  recordsBehaviour: boolean;
}

const RULES: Record<TaskType, TaskTypeRules> = {
  "bug fix": {
    meaning: "the code gives a wrong result for something it is already meant to do",
    doneMeans: "a test that failed on the old code because of the bug passes with the change, and behaviour the ticket does not mention stays as it was.",
    failingTestFirst: true,
    needsNewTest: false,
    plannedFilesOnly: false,
    recordsBehaviour: false,
  },
  feature: {
    meaning: "the ticket asks for behaviour the code was never meant to have",
    doneMeans:
      "the new behaviour works, new tests check it in every case the ticket names, and everything that worked before still gives the same results. No test has to fail before the code changes.",
    failingTestFirst: false,
    needsNewTest: true,
    plannedFilesOnly: false,
    recordsBehaviour: false,
  },
  refactor: {
    meaning: "the ticket asks for a different structure and says or implies that no result changes",
    doneMeans:
      "the structure the ticket asks for is in place and the existing code uses it, while every result stays exactly what it was for every input, odd and invalid ones included: keep a quirk rather than tidy it. The existing tests pass before and after, unchanged except for lines the approved plan lists. No test has to fail before the code changes.",
    failingTestFirst: false,
    needsNewTest: false,
    plannedFilesOnly: false,
    recordsBehaviour: true,
  },
  upgrade: {
    meaning: "the ticket asks to move a dependency, tool or language to another version",
    doneMeans: "the version the ticket names is in use, the code is adapted to it, and the build and every check stay green. No test has to fail before the code changes.",
    failingTestFirst: false,
    needsNewTest: false,
    plannedFilesOnly: false,
    recordsBehaviour: false,
  },
  "tests or docs": {
    meaning: "the ticket asks only for tests, documentation or comments, and the program itself stays as it is",
    doneMeans:
      "the tests or documentation the ticket asks for exist and are right about what the code does now, and the program behaves as before. New tests pass on the code as it is. Only test files and the files the approved plan lists may change.",
    failingTestFirst: false,
    needsNewTest: false,
    plannedFilesOnly: true,
    recordsBehaviour: false,
  },
};

// No type, or not sure: the rules every run had before types, so a missing guess never makes a run stricter.
const CHANGE: TaskTypeRules = {
  meaning: "none of these clearly, two of them at once, or you are not sure",
  doneMeans: "what the ticket asks for holds, shown by a test that failed before the change wherever a test can show it, and behaviour the ticket does not mention stays as it was.",
  failingTestFirst: true,
  needsNewTest: false,
  plannedFilesOnly: false,
  recordsBehaviour: false,
};

export const taskTypeRules = (taskType: string | null | undefined) => (isTaskType(taskType) ? RULES[taskType] : CHANGE);

/** The kind of task as the planner reads it: the label's, or the list to choose from. */
export const taskTypeForPlanner = (label: string | null | undefined) =>
  isTaskType(label)
    ? `${label}, set by a label on the ticket: leave taskType out. Done means: ${RULES[label].doneMeans}`
    : [
        "No label says it. Choose one and give it in taskType, with one line of why in taskTypeReason:",
        ...TASK_TYPES.map((type) => `- ${type}: ${RULES[type].meaning}. Done means: ${RULES[type].doneMeans}`),
        `- change: ${CHANGE.meaning}.`,
      ].join("\n");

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

/** The type as the plan proposed it (AgentPlan); empty when a label set it or the planner was not sure. */
export interface ProposedTaskType {
  taskType?: TaskType | null;
  taskTypeReason?: string;
}

/**
 * The line the pull request and the plan on the ticket give the type, after a blank line; none when neither a label nor the plan gave one.
 * `earlier` is the last plan's type, for a revision: one that changed says so, since it changes the run's rules (row 122, dynamic-csv #65).
 */
export const describeTaskType = (label: string | null | undefined, proposed: ProposedTaskType = {}, earlier?: TaskType | null) => {
  if (label) return `\n\n**Task type:** ${label} (from the ticket's label)`;
  const type = proposed.taskType ?? "change";
  const was = earlier === undefined ? type : (earlier ?? "change");
  if (!proposed.taskType && was === type) return "";
  return `\n\n**Task type:** ${type}${was === type ? "" : `, was ${was}`} (${proposed.taskTypeReason || "as the plan reads the ticket"})`;
};
