import path from "node:path";
import { DEFAULT_PROTECTED_PATHS as TOOLCHAIN_PROTECTED_PATHS } from "../toolchain";
import type { Toolchain } from "../toolchain/types";

export interface RepositoryPolicy {
  maxChangedFiles?: number;
  /** Characters of the project's instruction files given to the models; default MAX_INSTRUCTION_CHARS. */
  maxInstructionChars?: number;
  protectedPaths?: string[];
  /** Tool result limits for the agent; see TOOL_OUTPUT_DEFAULTS. */
  maxToolOutputChars?: number;
  maxReadLines?: number;
  /** How long setup may run, in seconds; default 900. */
  setupTimeoutSeconds?: number;
  /** Model calls per agent attempt; default AGENT_MAX_STEPS (150). */
  maxAgentSteps?: number;
  /** How long a run may take, in seconds; default EXECUTION_MAX_DURATION_SECONDS (1800). */
  maxRunSeconds?: number;
  /** Token budget for one execution; default EXECUTION_MAX_TOKENS. */
  maxRunTokens?: number;
  /** CPUs for each of the run's containers; default 2. */
  sandboxCpus?: number;
  /** Memory for each of the run's containers, in MB; default 2048. */
  sandboxMemoryMb?: number;
  /** Processes each of the run's containers may hold; default 256. */
  sandboxMaxProcesses?: number;
  /** How long one check or agent command may run, in seconds; default 300. */
  checkTimeoutSeconds?: number;
  /** Largest file edit_file may write, in bytes; default GENERATED_CODE_MAX_FILE_BYTES (500,000). */
  maxFileBytes?: number;
  /** Most bytes of a failed check's report files kept per attempt; default DEFAULT_MAX_REPORT_BYTES (20 MB), 0 keeps none. */
  maxReportBytes?: number;
  /** Follow-up rounds per pull request before the agent hands back; default DEFAULT_MAX_FOLLOW_UP_ROUNDS (20), 0 turns them off. */
  maxFollowUpRounds?: number;
  /** A listed review bot's findings start a round by themselves; default off, so a person starts every round. */
  botRoundsStart?: boolean;
  /** Rounds review bots may start per pull request, within maxFollowUpRounds; default DEFAULT_MAX_BOT_ROUNDS (2). */
  maxBotRounds?: number;
  /** Failed or blocked rounds in a row after which their feedback is no longer carried again; default DEFAULT_MAX_FAILED_ROUNDS (2), 0 never retries. */
  maxFailedRounds?: number;
  /** Earlier commits tried for setup when it fails on the run's own commit; default DEFAULT_SETUP_ANCESTORS (3), 0 tries none. */
  maxSetupAncestors?: number;
  /** Seconds a ticket's text must stay unchanged before it is planned or replanned; default DEFAULT_TICKET_SETTLE_SECONDS (60), 0 acts at once. */
  ticketSettleSeconds?: number;
  /** Existing test lines one plan may ask to change; default DEFAULT_MAX_TEST_CHANGE_LINES (40), 0 allows none. */
  maxTestChangeLines?: number;
}

// So the person approving a plan can still read the whole list.
export const DEFAULT_MAX_TEST_CHANGE_LINES = 40;
// Card 5's title and description were saved 31 s apart and planned as two edits (row 96); 60 s covers two polls.
export const DEFAULT_TICKET_SETTLE_SECONDS = 60;
// A red main is usually one bad merge; three earlier commits find the last that builds without long setups (row 111).
export const DEFAULT_SETUP_ANCESTORS = 3;

/** The policy's container and check limits; what the workspace functions take. */
export type SandboxLimits = Pick<
  RepositoryPolicy,
  "sandboxCpus" | "sandboxMemoryMb" | "sandboxMaxProcesses" | "checkTimeoutSeconds"
>;

// Used only when no toolchain is known; normally the toolchain's
// protectedPaths (its manifests and lockfiles) are the default.
export const DEFAULT_PROTECTED_PATHS = ["package.json", "package-lock.json", ".github"];
export const DEFAULT_MAX_CHANGED_FILES = 20;

/** Every path a change may not touch: the protected ones, and the files that list the project's dependencies. */
export const lockedPaths = (policy: RepositoryPolicy | null | undefined, toolchain: Pick<Toolchain, "protectedPaths" | "dependencyFiles">) => [
  ...new Set([...(policy?.protectedPaths ?? toolchain.protectedPaths), ...(toolchain.dependencyFiles ?? [])]),
];

/** Nobody has said which files list the dependencies, and only the default paths are locked: a changed manifest passes unnoticed (row 68). */
export const dependencyFilesUnknown = (policy: RepositoryPolicy | null | undefined, toolchain: Pick<Toolchain, "protectedPaths" | "dependencyFiles">) =>
  !toolchain.dependencyFiles && !policy?.protectedPaths && toolchain.protectedPaths.every((file) => TOOLCHAIN_PROTECTED_PATHS.includes(file));

/** True when `file` is a protected path or lies inside one. */
export const isProtectedPath = (file: string, protectedPaths: string[]) =>
  protectedPaths.some(
    (protectedPath) =>
      file === protectedPath || file.startsWith(`${protectedPath}/`),
  );

/**
 * For a kind of task that leaves the program alone (tests or docs work): why
 * `files` is refused, or undefined. What is "documentation" differs per
 * project, so the approved plan's own list decides, not file extensions.
 * `planned` may name a folder.
 */
export const checkPlannedFiles = (files: string[], planned: string[], isTestFile: (file: string) => boolean): string | undefined => {
  const allowed = planned.map((file) => path.posix.normalize(file.replace(/\\/g, "/")).replace(/\/$/, ""));
  const others = files.filter((file) => !isTestFile(file) && !isProtectedPath(file, allowed));
  return others.length
    ? `This ticket is tests or documentation work: only test files and the files the approved plan lists may change (${planned.join(", ")}), not ${others.join(", ")}.`
    : undefined;
};

/**
 * Returns feedback the agent can act on, or undefined when the change is
 * allowed. Violations are retried like failed verification, not thrown.
 */
export const checkRepositoryPolicy = (
  files: string[],
  policy: RepositoryPolicy | null | undefined,
  defaultProtectedPaths = DEFAULT_PROTECTED_PATHS,
): string | undefined => {
  const maxChangedFiles = policy?.maxChangedFiles ?? DEFAULT_MAX_CHANGED_FILES;
  const protectedPaths = policy?.protectedPaths ?? defaultProtectedPaths;

  const issues: string[] = [];
  if (files.length > maxChangedFiles)
    issues.push(
      `The change touches ${files.length} files; the limit is ${maxChangedFiles}. Make a smaller change.`,
    );
  const protectedFiles = files.filter((file) =>
    isProtectedPath(file, protectedPaths),
  );
  if (protectedFiles.length)
    issues.push(
      `The change modifies protected paths: ${protectedFiles.join(", ")}. Do not change: ${protectedPaths.join(", ")}.`,
    );

  return issues.length
    ? `Repository policy rejected the change. ${issues.join(" ")}`
    : undefined;
};

/**
 * Existing tests define what "working" means, so the change may add tests
 * but not modify or delete ones that exist at the base commit. Checked on
 * the final diff, because the agent can change files with commands as well
 * as with edit_file.
 */
export const checkExistingTests = (
  changes: Array<{ status: string; file: string }>,
  isTestFile: (file: string) => boolean,
  addsOnly: (file: string) => boolean = () => false,
): string | undefined => {
  const touched = changes.filter(
    (change) => change.status !== "A" && isTestFile(change.file) && !(change.status === "M" && addsOnly(change.file)),
  );
  if (!touched.length) return undefined;
  const describe = (change: { status: string; file: string }) =>
    `${change.file} (${change.status === "D" ? "deleted" : "modified"})`;
  return `Repository policy rejected the change. Existing test files may gain lines, but the lines they have must not be changed or removed, and the files must not be deleted: ${touched.map(describe).join(", ")}. Restore those lines and put new tests in new lines or new files.`;
};

/** One line of an existing test that the approved plan says must change (limitation 31). */
export interface TestLineChange {
  file: string;
  /** Line number at the base commit, from 1. */
  line: number;
  text: string;
  /** What the line should expect instead, in the planner's words. */
  expect: string;
}

export const testChangesOf = (value: unknown): TestLineChange[] =>
  Array.isArray(value)
    ? value.filter(
        (item): item is TestLineChange =>
          typeof item?.file === "string" && Number.isInteger(item.line) && typeof item.text === "string" && typeof item.expect === "string",
      )
    : [];

/** One line of a file that lists dependencies, as the approved plan changes it (limitation 52). */
export interface DependencyChange {
  file: string;
  /** Line number at the base commit, from 1. */
  line: number;
  /** The line as it is now, indentation included. */
  text: string;
  /** What takes its place: the line and a new one to add beside it, "" to remove it. */
  after: string;
  why: string;
}

export const dependencyChangesOf = (value: unknown): DependencyChange[] =>
  Array.isArray(value)
    ? value.flatMap((item: Partial<DependencyChange> | null) =>
        typeof item?.file === "string" && Number.isInteger(item.line) && typeof item.text === "string" && typeof item.after === "string"
          ? [{ file: item.file, line: item.line as number, text: item.text, after: item.after, why: typeof item.why === "string" ? item.why : "" }]
          : [],
      )
    : [];

/**
 * Whether a dependency that was there is changed or removed, not only a new one added beside it. The old line kept
 * as a whole line means added; a separator at its end does not count, since a list needs one before the next entry.
 */
export const replacesDependency = ({ text, after }: Pick<DependencyChange, "text" | "after">) => {
  const entry = (line: string) => line.trim().replace(/[\s,;]+$/, "");
  return !after.split(/\r?\n/).some((line) => entry(line) === entry(text));
};

/** The command that installs approved dependency lines; null when the repository has none. */
export const installCommand = (toolchain: Pick<Toolchain, "setup" | "updateDependencies">) => toolchain.updateDependencies ?? toolchain.setup;

/**
 * Whether an approved plan may change lines of `file`: it lists dependencies, and no other rule protects it.
 * CI and devcontainer files are never opened, even when the list names one: they run with more rights than the change.
 */
export const opensToPlan = (file: string, policy: RepositoryPolicy | null | undefined, toolchain: Pick<Toolchain, "protectedPaths" | "dependencyFiles">) => {
  const named = toolchain.dependencyFiles ?? [];
  const others = (policy?.protectedPaths ?? toolchain.protectedPaths).filter((entry) => !named.includes(entry));
  return isProtectedPath(file, named) && !isProtectedPath(file, [...TOOLCHAIN_PROTECTED_PATHS, ...others]);
};

/** `content` with the approved lines of one file in place, its line endings kept; undefined when a line is not the one named. */
export const withDependencyChanges = (content: string, changes: DependencyChange[]) => {
  const lines = content.split("\n");
  // From the last line up, so the numbers of the ones before it still hold.
  for (const { line, text, after } of [...changes].sort((a, b) => b.line - a.line)) {
    const now = lines[line - 1];
    if (now === undefined || now.replace(/\r$/, "") !== text) return undefined;
    const end = now.endsWith("\r") ? "\r" : "";
    lines.splice(line - 1, 1, ...(after === "" ? [] : after.split(/\r?\n/).map((next) => next + end)));
  }
  return lines.join("\n");
};

export const describeDependencyChange = ({ file, line, text, after }: DependencyChange) =>
  `${file} line ${line}: \`${text.trim()}\` → ${after === "" ? "removed" : after.split(/\r?\n/).map((next) => `\`${next.trim()}\``).join(" and ")}`;

/** Whether `text` is line `line` (from 1) of `content`, indentation aside. */
export const isLine = (content: string, line: number, text: string) => content.split(/\r?\n/)[line - 1]?.trim() === text.trim();

/** `base` without the lines the approved plan lets change; what is left still has to be kept. */
export const withoutApprovedLines = (base: string, file: string, approved: TestLineChange[]) => {
  const dropped = new Set(approved.filter((change) => change.file === file && isLine(base, change.line, change.text)).map((change) => change.line));
  return base.split(/\r?\n/).filter((_line, index) => !dropped.has(index + 1)).join("\n");
};

/**
 * True when `next` keeps every line of `base`, in order: lines were only
 * added. A project that lists its tests in a file under the test folder
 * (catch2's tests/CMakeLists.txt) needs a line added there for a new test to
 * be built at all; adding lines cannot change what an existing test checks
 * the way editing or removing them can.
 */
export const onlyAddsLines = (base: string, next: string) => {
  const kept = base.split(/\r?\n/);
  if (kept[kept.length - 1] === "") kept.pop();
  const lines = next.split(/\r?\n/);
  let from = 0;
  for (const line of kept) {
    from = lines.indexOf(line, from) + 1;
    if (!from) return false;
  }
  return true;
};

/**
 * The line of `base` that one edit, from `before` to `next`, changes or removes, with its number in `before`; a line with
 * text before a blank one. For the refusal to name: an agent that dropped the last "}" was not told so and made a new
 * test file (77b769b0). Only what the edit replaced is searched, or a "}" further down would pass for the lost one.
 */
export const droppedLine = (base: string, before: string, next: string) => {
  const from = before.split(/\r?\n/);
  const to = next.split(/\r?\n/);
  const shorter = Math.min(from.length, to.length);
  let start = 0;
  while (start < shorter && from[start] === to[start]) start += 1;
  let end = 0;
  while (end < shorter - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end += 1;
  const kept = to.slice(start, to.length - end);
  const locked = new Set(base.split(/\r?\n/));
  let at = 0;
  const lost = from.slice(start, from.length - end).flatMap((text, index) => {
    const found = kept.indexOf(text, at);
    if (found >= 0) at = found + 1;
    return found < 0 && locked.has(text) ? [{ line: start + index + 1, text }] : [];
  });
  return lost.find((entry) => entry.text.trim()) ?? lost[0];
};

/** The lines `next` has that `base` does not, blank ones left out: what was added to an existing file. */
export const addedLines = (base: string, next: string) => {
  const left = new Map<string, number>();
  for (const line of base.split(/\r?\n/)) left.set(line, (left.get(line) ?? 0) + 1);
  return next.split(/\r?\n/).filter((line) => {
    const count = left.get(line) ?? 0;
    if (count) left.set(line, count - 1);
    return !count && line.trim() !== "";
  });
};
