import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { config } from "../../config";
import { findSymlink, isGitPath, resolveInsideRoot } from "../../utils/safePath";
import { DEFAULT_MAX_TEST_CHANGE_LINES, DependencyChange, TestLineChange, checkPlannedFiles, describeDependencyChange, isLine, isProtectedPath, addedLines, droppedLine, onlyAddsLines, withoutApprovedLines } from "../agentGraph/repoPolicy";
import { ToolDefinition } from "../llm/types";
import { MAX_DECISIONS, readDecisions } from "../planDecisions";
import { TASK_TYPES } from "../taskTypes";
import { SandboxResult } from "../workspaceService";

/**
 * Tools the agent uses inside a run's workspace. Every safety rule is
 * enforced here, in the tool, whatever the prompt or a skill says. A denied
 * or failed call is returned to the model as a result it can act on; only
 * bugs in this module throw.
 */

export interface ToolContext {
  /** Host path of the run's workspace (bind-mounted into the sandbox). */
  root: string;
  protectedPaths: string[];
  /** Checks run_check may run, by name: the repository toolchain's checks. */
  checkScripts: string[];
  /** Runs the named check's command in the run's sandbox. */
  runCheck: (check: string) => Promise<SandboxResult>;
  /** Runs a shell command in the run's sandbox (no network). */
  runCommand: (command: string, timeoutMs: number) => Promise<SandboxResult>;
  /** Gives repository-relative paths a container wrote as root back to this process; false if none can be. */
  reclaimPaths?: (paths: string[]) => Promise<boolean>;
  /** Runs `work` on the change, then puts the change back exactly as it was before it. */
  asItIsNow?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Whether a repository-relative path is a test file, per the toolchain. */
  isTestFile: (file: string) => boolean;
  /** Whether a file is tracked at the base commit; new files are not "existing" tests. */
  isBaseFile: (file: string) => boolean;
  /** A tracked file's content at the base commit; the file as it is now where unset. */
  baseContent?: (file: string) => Promise<string>;
  /** Lines of existing tests the approved plan lets the run change or remove. */
  approvedTestLines?: TestLineChange[];
  /** Whether the problem was shown before code changed; updated by the tools. */
  reproduction: Reproduction;
  /** The repository's output limits; TOOL_OUTPUT_DEFAULTS where unset. */
  limits?: Partial<ToolOutputLimits> & { checkTimeoutSeconds?: number; maxFileBytes?: number; maxTestChangeLines?: number };
  /** Checks that failed on the unmodified code, with the end of that output. */
  failingBefore?: Record<string, string>;
  /** What must be shown to hold; finish(done) names the test of each, or why there is none. */
  cases?: Cases;
  /** The run's new and changed test files, repository-relative. */
  changedTestFiles?: () => Promise<string[]>;
  /** Every file the run changed so far, repository-relative. */
  changedFiles?: () => Promise<string[]>;
  /** The kind of task asks for new tests: finish(done) waits for one, or for skip_reproduction's reason. */
  needsNewTest?: boolean;
  /** The kind of task asks for tests of what the code does today before it changes; code waits until `recorded` is set. */
  behaviour?: { recorded?: RecordedTests; /** The attempt continues from a change already made, so nothing can be recorded any more. */ open?: boolean; /** finish has asked once for a recorded file that is gone. */ askedForFile?: boolean };
  /** The kind of task lets only tests and these files, the approved plan's, change. */
  plannedFiles?: string[];
  /** The ticket's stated requirements, for submit_plan and the verdict. */
  requirements?: StatedRequirements;
  /** The approved plan (or, in a follow-up round, what people asked for) and the diff change only test files, or the task is tests or docs work: the verdict may answer sourceChanged "not needed". */
  testsOnlyChange?: boolean;
  /** A follow-up round's findings from review bots, by their feedback number; answer_finding fills in the answers. */
  findings?: Finding[];
  /** The project before approved lines changed or removed a dependency; compare_versions runs on it (limitation 135). */
  oldVersion?: OldVersion;
  /** Whether a file lists the project's dependencies and an approved plan may change its lines. */
  dependencyFile?: (file: string) => boolean;
  /** The lines of a file at the base commit that the change rewrites, as [first, last]. */
  changedLines?: (file: string) => Promise<Array<[number, number]>>;
}

/** A command run on the old version and on the change, with the files it needs that the old code lacks. */
export interface Comparison {
  command: string;
  files: string[];
}

export interface OldVersion {
  run: (command: string, files: string[], timeoutMs: number) => Promise<{ old: SandboxResult; now: SandboxResult }>;
  /** The last comparisons that gave a result, oldest first; verification repeats them on the final change. */
  made: Comparison[];
  /** The agent's reason for comparing nothing. */
  notNeeded?: string;
  /** finish reminded the agent once; it does not again. */
  asked?: boolean;
}

/** A review bot's finding in a follow-up round (roadmap Phase 7, step 10) and the agent's answer to it. */
export interface Finding {
  /** "Feedback N" in the round's ticket. */
  number: number;
  feedbackId: string;
  /** The code it names at the round's base; no lines when the comment is outdated or names none. */
  location?: { path: string; start?: number; end?: number };
  answer?: { verdict: "fixed" | "not_changed" | "needs_decision"; reason: string; test?: string; command?: string };
}

/** Whether changed line ranges reach a finding's lines (any change to its file when it names none). */
export const touchesFinding = (ranges: Array<[number, number]>, location: NonNullable<Finding["location"]>) =>
  location.start === undefined || location.end === undefined
    ? ranges.length > 0
    : ranges.some(([first, last]) => first <= (location.end as number) && last >= (location.start as number));

export const describeLocation = (location: NonNullable<Finding["location"]>) =>
  location.start === undefined ? location.path : `${location.path} line${location.start === location.end ? ` ${location.start}` : `s ${location.start}-${location.end}`}`;

/** A case the reviewer found untested, and the repository names a test for it must use. */
export interface RequestedTest {
  case: string;
  mustReach: string[];
}

/**
 * The cases finish(done) accounts for (limitation 65): the approved plan's
 * examples, then the tests the last review asked for, numbered from 1.
 */
export interface Cases {
  list: Array<{ text: string; /** Names the last review said a test for it must use. */ mustReach?: string[] }>;
  /** finish was refused for them once; it is not refused again. */
  refused?: boolean;
  /** The agent's answers when finish was accepted, for the reviewer. */
  report?: string;
}

/** The numbered cases as the agent's prompt gives them. */
export const describeCases = (cases: Cases | undefined) =>
  cases?.list.length
    ? cases.list
        .map((item, index) => `${index + 1}. ${item.text.slice(0, MAX_CASE_CHARS)}${item.mustReach ? ` (the last review found no test for this; a test of it uses ${item.mustReach.join(", ")})` : ""}`)
        .join("\n")
    : "None: leave cases out when you call finish.";

/**
 * The ticket's stated requirements, in its own words (limitation 64): 5 of 5
 * point-5 plans dropped at least one. submit_plan maps each to an example or
 * a question, and the reviewer's verdict answers each.
 */
export interface StatedRequirements {
  list: string[];
  /** submit_plan refusals so far; after MAX_PLAN_REFUSALS the plan goes to the person with the gaps as questions. */
  refusals: number;
}

/**
 * New tests that passed on the unchanged code: what it does today (limitation 19). Kept as they were
 * then, so that verification runs exactly those on the old code, whatever lines they gain later.
 */
export interface RecordedTests {
  files: Record<string, string>;
  /** Every other test file the change had touched by then (a fixture, the project's list of tests): needed to run them, not held to. */
  beside: Record<string, string>;
  /** The run_command commands and the checks that ran them. */
  commands: string[];
  checks: string[];
}

export interface ToolOutputLimits {
  /** Most characters one tool result may hold. */
  maxOutputChars: number;
  /** Most lines one read_file call returns. */
  maxReadLines: number;
}

// Command output is capped like Codex CLI's (about 10 KB, start and end kept). A repository
// may set other limits up to TOOL_OUTPUT_CEILINGS (the earlier defaults).
export const TOOL_OUTPUT_DEFAULTS: ToolOutputLimits = { maxOutputChars: 10_000, maxReadLines: 400 };
export const TOOL_OUTPUT_CEILINGS: ToolOutputLimits = { maxOutputChars: 20_000, maxReadLines: 400 };

/**
 * Code (non-test files) may change only once a new test has failed, or the
 * agent has said why no test can show the ticket's change. Prompts asked for
 * this and models skipped it; the tools enforce it.
 */
export interface Reproduction {
  /** A check or command failed after a new test file was written. */
  shown: boolean;
  /** A new test file was written in this attempt. */
  newTest: boolean;
  /** The agent's reason for not showing the problem with a test. */
  skipped?: string;
  /** The kind of task that needs no test to fail first (a refactor, say): code may change right away. */
  notRequiredFor?: string;
  /** The run_command command that runs the agent's test; verification runs it again. */
  command?: string;
  /** `command` passed the last time the agent ran it; finish(done) waits for this. */
  confirmed?: boolean;
  /** finish was refused once, so the agent knows its last passing command is taken instead. */
  asked?: boolean;
  /** The latest run_command, when it passed. */
  lastPassed?: string;
  /** Every run_command that passed, oldest first, each once at its latest place. */
  passed?: string[];
  /** The command that showed the problem, when it never passed and another took its place. */
  replaced?: string;
  /** A project check passed and nothing was edited since. */
  checked?: boolean;
  /** A command that failed after the test was written, never passed and was not held to be the test. */
  notHeld?: string;
}

/**
 * The command that showed the problem, as a check verification runs after
 * the repository's own: the agent's new test must pass on the final change.
 * Without it a new test file that no check runs (jq-2821, run 7) passes as
 * "verified". None when the problem was shown by a check, which runs anyway.
 */
export const agentTestCheck = (reproduction: Pick<Reproduction, "command">) =>
  reproduction.command
    ? { name: `agent's test (${reproduction.command.slice(0, 200)})`, command: ["sh", "-c", reproduction.command] }
    : undefined;

/** Whether a command names a file, by path or by file name without its extension. */
export const namesFile = (file: string, command: string) =>
  command.includes(file) || command.includes(path.posix.basename(file).replace(/\.[^.]*$/, ""));

/**
 * For each changed test file the agent's test command does not name, the last
 * passing run_command that names it (by path or by file name without its
 * extension). Verification replays these too: with a check already failing
 * before the change, tests of the plan's other cases in other files were
 * never evidence, and the reviewer rejected every attempt (gson-1555, row 113).
 */
export const otherTestCommands = (passed: string[] | undefined, testFiles: string[], first: string | undefined, codeFiles: string[] = []) => {
  // A command that also names the changed code reads the change (git diff, cat), it does not test it: gson-1555's
  // `git diff -- <the change's files>` passed and named every test file.
  const runsTests = (command: string) => !codeFiles.some((file) => command.includes(file));
  const commands = new Set<string>();
  for (const file of testFiles) {
    if (first && namesFile(file, first)) continue;
    const last = [...(passed ?? [])].reverse().find((command) => namesFile(file, command) && runsTests(command));
    if (last && last !== first) commands.add(last);
  }
  return [...commands];
};

/**
 * How the problem was shown, for the reviewer. run_command can change files
 * past the gate, so a code change without a failing test is reported as such.
 */
export const describeReproduction = (reproduction: Reproduction, codeChanged: boolean) =>
  reproduction.skipped
    ? `Skipped by the agent: ${reproduction.skipped}`
    : reproduction.notRequiredFor
      ? // Not "failed before the code changed": without the gate nothing says when it failed.
        `Not required: the approved kind of task is "${reproduction.notRequiredFor}", where no test has to fail before the code changes.${reproduction.notHeld ? ` A command that failed after the new test was written never passed, and verification does not run it again: it may not be a test (${reproduction.notHeld.slice(0, 200)}).` : ""}${reproduction.replaced ? ` The agent's test command never passed (${reproduction.replaced.slice(0, 200)}); it confirmed its change with another, which verification ran again (${(reproduction.command ?? "").slice(0, 200)}). Check that this command really runs the new test.` : ""}`
    : reproduction.replaced
      ? `A new test failed before the code changed, but the command that showed it never passed afterwards (${reproduction.replaced.slice(0, 200)}). The agent confirmed its change with another command, which verification ran again (${(reproduction.command ?? "").slice(0, 200)}). Check that this command really runs the new test.`
      : reproduction.shown
      ? "A new test failed before the code changed."
      : codeChanged
        ? "Not shown: code outside test files changed without a new test failing first."
        : "No code outside test files changed.";

/** For the reviewer: whether tests of today's behaviour came first, where the kind of task asks for them. */
export const describeBehaviour = ({ behaviour, reproduction }: Pick<ToolContext, "behaviour" | "reproduction">, codeChanged: boolean) =>
  !behaviour || !codeChanged || reproduction.skipped
    ? ""
    : behaviour.recorded
      ? `\nTests of what must stay the same, passed before the code changed, in: ${Object.keys(behaviour.recorded.files).join(", ")}.`
      : // A retry on a kept change: an earlier attempt settled it, perhaps by a reason to skip that is not known here.
        behaviour.open
        ? ""
        : "\nCode changed before any test of what must stay the same had passed on the old code.";

export type ToolStatus = "COMPLETED" | "DENIED" | "FAILED";

export interface ToolOutcome {
  status: ToolStatus;
  output: string;
  /** Set by finish: the agent's own verdict on the run. */
  finish?: { status: "done" | "blocked"; summary: string; /** What the ticket demands and the change does not meet, for the person to accept or not (row 136). */ notMet?: string[] };
  /** Set by verdict: the reviewer's decision on the diff. */
  verdict?: ReviewVerdict;
  /** Set by submit_plan: the plan as the planner gave it. */
  plan?: Record<string, unknown>;
}

export interface ReviewVerdict {
  approved: boolean;
  issues: string[];
  summary: string;
  /** Remarks that do not reject the change, for the person approving it. */
  suggestions?: string[];
  /** The reviewer's checklist answers, when it gave them. */
  checks?: Record<string, { answer: string; evidence: string }>;
  /** On a rejection: the cases without a test, for the next attempt's finish. */
  missingTests?: RequestedTest[];
  /** On a rejection: only the checks about tests said no, so the next attempt keeps the change (row 85). */
  testsOnly?: boolean;
  /** As testsOnly, and the reviewer listed no issue besides: nothing at all is said against the code. */
  nothingBesidesTests?: boolean;
}

/** Checks about the tests alone; a "no" to these says nothing against the code. */
const TEST_CHECKS = new Set(["testsCallExistingCode", "casesCovered"]);

const MAX_LIST_ENTRIES = 500;
const MAX_READ_BYTES = 5_000_000;
const MAX_SEARCH_MATCHES = 100;
const MAX_SEARCH_FILE_BYTES = 1_000_000;
const MAX_MATCH_LINE_CHARS = 300;
export const CHECK_TIMEOUT_MS = 300_000;
const MAX_COMMAND_CHARS = 4000;
// Dependencies, caches and build output of the common toolchains.
const SKIPPED_DIRS = new Set([
  ".git",
  "node_modules",
  "vendor",
  ".venv",
  "__pycache__",
  "target",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".gradle",
]);

export const SANDBOX_TOOLS: ToolDefinition[] = [
  {
    name: "list_files",
    description:
      "List files under a directory of the repository (recursive, skips node_modules, .git and build output).",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: 'Directory relative to the repository root; default "."' } },
    },
  },
  {
    name: "read_file",
    description: `Read a file. Each line is shown as its number, a tab, then the line; the number and the tab are not part of the file. At most ${TOOL_OUTPUT_DEFAULTS.maxReadLines} lines per call; use startLine/endLine to page through larger files.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the repository root" },
        startLine: { type: "integer", description: "First line to read (1-based)" },
        endLine: { type: "integer", description: "Last line to read (inclusive)" },
      },
      required: ["path"],
    },
  },
  {
    name: "search_code",
    description: `Find lines containing a piece of text (plain text, not a regex; case-insensitive). Returns up to ${MAX_SEARCH_MATCHES} matches as path:line: text.`,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to look for" },
        path: { type: "string", description: 'Directory or file to search; default "."' },
      },
      required: ["query"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace one exact piece of text in a file. oldText must appear exactly once; include enough surrounding lines to make it unique. To create a new file, pass an empty oldText. Protected paths cannot be changed. An existing test file can only gain lines (for example to add a new test to the project's list of tests); the lines it has cannot be changed or removed, so put new tests on new lines of the file that tests that code, or in a new file when none does. Files other than tests can be changed only after a new test you wrote has failed in run_check or run_command (or, where the task says to record today's behaviour first, has passed on the unchanged code), or after skip_reproduction.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the repository root" },
        oldText: { type: "string", description: "Exact text to replace, with its indentation as in the file and without read_file's line numbers and the tab after them; or empty to create a new file" },
        newText: { type: "string", description: "Replacement text (the whole content for a new file)" },
      },
      required: ["path", "oldText", "newText"],
    },
  },
  {
    name: "run_check",
    description:
      "Run one of the repository's checks by name (for example test, lint or build, as configured for its language) and see its output.",
    parameters: {
      type: "object",
      properties: { check: { type: "string", description: "Check name, e.g. test" } },
      required: ["check"],
    },
  },
  {
    name: "run_command",
    description:
      "Run a shell command in the repository's sandbox and see its output and exit code: build, run tests or a single test, use the language's tools, inspect the environment. The working directory is the repository root; there is no network, and dependencies are already installed. Files the command changes are part of your change, and the same rules apply to them: protected files must not change, and existing test files may only gain lines, except the lines the approved plan lists under testsToChange. .git is read-only.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command (run with sh -c)" },
        timeoutSeconds: {
          type: "integer",
          // shortcut: names the default, not a repository's own checkTimeoutSeconds (which still applies when this is omitted); build the tool list per repository if agents pass 300 on long builds.
          description: `Time limit in seconds; default and maximum ${CHECK_TIMEOUT_MS / 1000}`,
        },
      },
      required: ["command"],
    },
  },
  {
    name: "skip_reproduction",
    description:
      "Say why no test can show this ticket's change (for example documentation or configuration only), so files other than tests can be changed without a failing test first. The reviewer sees the reason.",
    parameters: {
      type: "object",
      properties: { reason: { type: "string", description: "Why a test cannot show the change" } },
      required: ["reason"],
    },
  },
  {
    name: "finish",
    description:
      'End the run. Use status "done" when the change is complete, or "blocked" when the ticket cannot or should not be done at all (unclear, impossible or unsafe); explain why in the summary. A change that does everything but one demand it cannot fully meet is "done" with notMet.',
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["done", "blocked"] },
        summary: { type: "string", description: "What was changed, or why the ticket is blocked" },
        cases: {
          type: "array",
          description: 'With status "done": one entry for each of the numbered "Cases to account for", with test and file, or with reason. Leave it out when there are none',
          items: {
            type: "object",
            properties: {
              case: { type: "integer", description: "The case's number" },
              test: { type: "string", description: "The name of the test that checks this case, as written in its file; a test the project already had counts" },
              file: { type: "string", description: "The file that test is in" },
              reason: { type: "string", description: "Why no test checks this case, when none does; or, beside a test, how the plan's example contradicts the ticket" },
            },
            required: ["case"],
          },
        },
        notMet: {
          type: "array",
          items: { type: "string" },
          description: 'What the ticket demands that this change does not fully meet, after you tried: one entry each, with its words, the exact input or situation, the result before and now, and why. A person decides on it before anything is published. Leave it out when everything is met',
        },
      },
      required: ["status", "summary"],
    },
  },
];

/** Given to a follow-up round only when review bots' findings are in it. */
export const ANSWER_FINDING_TOOL: ToolDefinition = {
  name: "answer_finding",
  description:
    'Record your answer to one finding from a review bot (a "Feedback N" marked as a finding). "fixed": the finding was real, a new test you wrote failed because of it and passes now; name that test, and give the command that runs only that test (it must contain the test\'s name). Verification runs that command without your change to the files that are not tests, where it must fail, and with it, where it must pass; a test that passes without your change does not show the finding. "not_changed": it is not real or not worth changing; say why, pointing at the code (file and line) or at a test that shows it. "needs_decision": fixing it would change behaviour the ticket did not ask for; say what a person must decide. Call it again to change an answer. Every answer is posted on the pull request.',
  parameters: {
    type: "object",
    properties: {
      feedback: { type: "integer", description: "The N of the finding's \"Feedback N\"" },
      verdict: { type: "string", enum: ["fixed", "not_changed", "needs_decision"] },
      reason: { type: "string", description: "Why, in one or two sentences" },
      test: { type: "string", description: "fixed only: the name of the test that showed it, as written in its file" },
      command: { type: "string", description: "fixed only: the command that runs only that test, containing its name" },
    },
    required: ["feedback", "verdict", "reason"],
  },
};

/** Given only to a run that changes or removes a dependency and could keep the old version. */
export const COMPARE_VERSIONS_TOOL: ToolDefinition = {
  name: "compare_versions",
  description:
    "Run one shell command on the code as it was before this ticket, with the old package installed, and on your change, and see both results. The command must print what the code gives, and call it in a way that works on both. No network; the working directory is the repository root. It is run again when your change is verified, so put the inputs in the command itself, or in a file that stays in your change and is listed in files. If nothing can be compared, give only notNeeded.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command (run with sh -c), the same for both versions" },
      files: { type: "array", items: { type: "string" }, description: "Test files and new files of your change that the command needs; they are copied to the old version for this command. Changed source files cannot be listed" },
      timeoutSeconds: { type: "integer", description: `Time limit in seconds for each version; default and maximum ${CHECK_TIMEOUT_MS / 1000}` },
      notNeeded: { type: "string", description: "Instead of a command: why the two versions cannot be compared on this ticket. The reviewer and the person approving see it" },
    },
  },
};

/** The reviewer's checklist (see reviewer prompts); a "no" to any rejects. */
const REVIEW_CHECKS = {
  sourceChanged: {
    question: "Does the diff change the code that produces the wrong behaviour?",
    // The BOM ticket's plan said the code already worked and added a test; "no" was the only other answer (row 84).
    other: ["not needed"],
  },
  newCodeCalled: {
    question: "Is every name the diff adds used by the existing code the ticket is about?",
    other: ["none added"],
  },
  testsCallExistingCode: {
    question: "Do the new tests call the existing code the ticket is about?",
    other: ["no tests"],
  },
  exampleWorks: {
    question: "Does the ticket's example give the expected result with the change?",
    other: ["no example"],
  },
  // catch2-2128 (Luna x2, Sol x2): the ticket said "all other operators", the tests reached only `==`.
  casesCovered: {
    question: "Does a test that verification ran reach every case the ticket or plan names and every place the diff changes alike?",
    other: ["none named"],
  },
};

const reviewCheck = (other: string[]) =>
  z.object({ answer: z.enum(["yes", "no", ...other] as [string, ...string[]]), evidence: z.string().trim().min(1) });

// 0 or null means "none": `"question": 0` refused a whole plan twice (row 83, e7c759ab and 9ffdfc72).
const noneOrNumber = z.number().int().nonnegative().nullish().transform((n) => n || undefined);

const caseText = z.string().trim().transform((text) => text.slice(0, 500)).nullish().catch(undefined);
const CASE_ANSWER = z.object({ case: z.coerce.number().int().positive(), test: caseText, file: caseText, reason: caseText });
const MAX_CASE_CHARS = 300;
const MAX_NOT_MET = 10;
const notMetOf = (given: unknown[]) =>
  given.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").slice(0, MAX_NOT_MET).map((entry) => entry.replace(/\s+/g, " ").trim().slice(0, 1000));

const ARGS = {
  list_files: z.object({ path: z.string().optional() }),
  read_file: z.object({
    path: z.string(),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
  }),
  search_code: z.object({ query: z.string().min(1), path: z.string().optional() }),
  edit_file: z.object({ path: z.string(), oldText: z.string(), newText: z.string() }),
  run_check: z.object({ check: z.string() }),
  run_command: z.object({
    command: z.string().min(1).max(MAX_COMMAND_CHARS),
    timeoutSeconds: z.number().int().positive().optional(),
  }),
  compare_versions: z
    .object({
      command: z.string().trim().min(1).max(MAX_COMMAND_CHARS).optional(),
      files: z.array(z.string().trim().min(1)).max(20).default([]),
      timeoutSeconds: z.number().int().positive().optional(),
      notNeeded: z.string().trim().min(1).max(1000).optional(),
    })
    // With both, the command says more than a reason not to run one.
    .refine((args) => args.command !== undefined || args.notNeeded !== undefined, "needs a command, or notNeeded with the reason"),
  skip_reproduction: z.object({ reason: z.string().trim().min(1) }),
  answer_finding: z.object({
    feedback: z.number().int().positive(),
    verdict: z.enum(["fixed", "not_changed", "needs_decision"]),
    reason: z.string().trim().min(1).max(1000),
    test: z.string().trim().min(1).max(300).optional(),
    command: z.string().trim().min(1).max(1000).optional(),
  }),
  // cases is read entry by entry (CASE_ANSWER): a badly filled list must not cost the finish itself.
  finish: z.object({ status: z.enum(["done", "blocked"]), summary: z.string().min(1), cases: z.array(z.unknown()).default([]).catch([]), notMet: z.array(z.unknown()).default([]).catch([]) }),
  submit_plan: z.object({
    summary: z.string().trim().min(1),
    // Anything else, "change" included, is no type: a guess must never cost the plan (row 83).
    taskType: z.enum(TASK_TYPES).optional().catch(undefined),
    taskTypeReason: z.string().optional().catch(undefined),
    expectedBehaviour: z.array(z.string()).min(1),
    questions: z.array(z.string()).default([]),
    // Read by readDecisions: a badly formed one must not cost the plan.
    decisions: z.array(z.unknown()).default([]).catch([]),
    filesToEdit: z.array(z.string()).default([]),
    risk: z.enum(["low", "medium", "high"]),
    testStrategy: z.array(z.string()).default([]),
    testedBy: z
      .array(z.object({ file: z.string().trim().min(1), answer: z.enum(["tests", "no test", "nothing to test"]), tests: z.array(z.string().trim().min(1)).default([]) }))
      .default([]),
    testsToChange: z
      .array(z.object({ file: z.string().trim().min(1), line: z.number().int().positive(), text: z.string().trim().min(1), expect: z.string().trim().min(1) }))
      .default([]),
    // Not trimmed: the indentation is part of the line that is written.
    dependencyChanges: z
      .array(
        z.object({
          file: z.string().trim().min(1),
          line: z.number().int().positive(),
          text: z.string().max(5000),
          after: z.string().max(5000).transform((text) => text.replace(/\r?\n$/, "")),
          why: z.string().trim().default(""),
        }),
      )
      .default([]),
    requirements: z
      .array(z.object({ requirement: z.number().int().positive(), example: noneOrNumber, question: noneOrNumber, decision: noneOrNumber, file: z.string().trim().nullish() }))
      .default([]),
  }),
  verdict: z.object({
    sourceChanged: reviewCheck(REVIEW_CHECKS.sourceChanged.other),
    newCodeCalled: reviewCheck(REVIEW_CHECKS.newCodeCalled.other),
    testsCallExistingCode: reviewCheck(REVIEW_CHECKS.testsCallExistingCode.other),
    exampleWorks: reviewCheck(REVIEW_CHECKS.exampleWorks.other),
    casesCovered: reviewCheck(REVIEW_CHECKS.casesCovered.other),
    missingTests: z
      .array(z.object({ case: z.string().trim().min(1), mustReach: z.array(z.string().trim().min(1)).min(1).max(10) }))
      .max(20)
      .default([]),
    requirements: z
      .array(z.object({ requirement: z.number().int().positive(), answer: z.enum(["yes", "no"]), evidence: z.string().trim().min(1) }))
      .default([]),
    issues: z.array(z.string()),
    suggestions: z.array(z.string()).default([]),
    summary: z.string().min(1),
  }),
};

const READ_ONLY_TOOLS = new Set(["list_files", "read_file", "search_code"]);

/**
 * The reviewer's tools: reading the changed repository, then one verdict.
 * executeTool refuses everything else when given this list.
 */
export const REVIEW_TOOLS: ToolDefinition[] = [
  ...SANDBOX_TOOLS.filter((tool) => READ_ONLY_TOOLS.has(tool.name)),
  {
    name: "verdict",
    description:
      "End the review: answer every checklist item with its evidence and list any other problems. Any \"no\" answer or listed issue rejects the change.",
    parameters: {
      type: "object",
      properties: {
        ...Object.fromEntries(
          Object.entries(REVIEW_CHECKS).map(([name, check]) => [
            name,
            {
              type: "object",
              description: check.question,
              properties: {
                answer: { type: "string", enum: ["yes", "no", ...check.other] },
                evidence: { type: "string", description: "File and line, or the search you ran" },
              },
              required: ["answer", "evidence"],
            },
          ]),
        ),
        missingTests: {
          type: "array",
          description: "When testsCallExistingCode or casesCovered is no: each case without a test, and the names a test for it must use (see the prompt). Empty otherwise",
          items: {
            type: "object",
            properties: {
              case: { type: "string", description: "The case, in the ticket's or the plan's words" },
              mustReach: {
                type: "array",
                items: { type: "string" },
                description: "Names from this repository's code that a test for this case has to call, exactly as written",
              },
            },
            required: ["case", "mustReach"],
          },
        },
        requirements: {
          type: "array",
          description: "One answer per numbered requirement in the internal plan (see the prompt); one not answered, or answered no, rejects the change. Empty if the plan lists none",
          items: {
            type: "object",
            properties: {
              requirement: { type: "integer", description: "The requirement's number" },
              answer: { type: "string", enum: ["yes", "no"] },
              evidence: { type: "string", description: "The line of the diff or the test that does it, or what in the approved plan settles it" },
            },
            required: ["requirement", "answer", "evidence"],
          },
        },
        issues: {
          type: "array",
          items: { type: "string" },
          description: "Problems that make the change wrong (see the prompt); each rejects it. Empty if none",
        },
        suggestions: {
          type: "array",
          items: { type: "string" },
          description: "Other remarks (style, comments, naming, unused inputs); shown to the approver, never reject",
        },
        summary: { type: "string", description: "What you checked and what you concluded" },
      },
      required: [...Object.keys(REVIEW_CHECKS), "issues", "summary"],
    },
  },
];

/**
 * The planner's tools: reading the repository, then one plan (see planner
 * prompts). executeTool refuses everything else when given this list.
 */
export const PLAN_TOOLS: ToolDefinition[] = [
  ...SANDBOX_TOOLS.filter((tool) => READ_ONLY_TOOLS.has(tool.name)),
  {
    name: "submit_plan",
    description: "End planning: give the plan for the person to approve. Call it once, after reading the code the ticket is about.",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", description: "One or two sentences: what will change and why" },
        taskType: { type: "string", enum: [...TASK_TYPES, "change"], description: 'The kind of task (see the prompt); "change" when not sure. Leave out when a label set it' },
        taskTypeReason: { type: "string", description: "One line: what in the ticket makes it that kind of task" },
        expectedBehaviour: {
          type: "array",
          items: { type: "string" },
          description: 'Concrete examples, each "given ..., the code now gives ...; after the change it gives ..." with specific results',
        },
        questions: {
          type: "array",
          items: { type: "string" },
          description: 'Notes the person should read but need not answer, such as another reading of the ticket: "if you meant ..., then given ... the result would be ... instead". Empty if none',
        },
        decisions: {
          type: "array",
          description: `What only the person can settle and changes the work (see the prompt). They must answer each before the work starts. At most ${MAX_DECISIONS}; empty if none`,
          items: {
            type: "object",
            properties: {
              question: { type: "string", description: "One question, in plain words" },
              options: {
                type: "array",
                description: "Two to four answers to choose from. The person can also write their own, so do not add one for that",
                items: {
                  type: "object",
                  properties: {
                    answer: { type: "string", description: "The answer, in a few words" },
                    leadsTo: { type: "string", description: "What the change does with this answer, in one line" },
                  },
                  required: ["answer", "leadsTo"],
                },
              },
              recommended: { type: "integer", description: "Number of the option the plan is written for, from 1" },
            },
            required: ["question", "options", "recommended"],
          },
        },
        filesToEdit: { type: "array", items: { type: "string" }, description: "Relative paths" },
        risk: { type: "string", enum: ["low", "medium", "high"] },
        testStrategy: { type: "array", items: { type: "string" }, description: "Check names or commands" },
        testedBy: {
          type: "array",
          description:
            "One entry per file in filesToEdit that exists and is not a test: whether an existing test reaches the code you plan to change in it, directly or through its callers. Required for each such file",
          items: {
            type: "object",
            properties: {
              file: { type: "string", description: "Relative path, as in filesToEdit" },
              answer: { type: "string", enum: ["tests", "no test", "nothing to test"], description: '"nothing to test" for documentation and other files no test can check' },
              tests: { type: "array", items: { type: "string" }, description: 'With "tests": the existing test files that reach it, relative paths' },
            },
            required: ["file", "answer"],
          },
        },
        testsToChange: {
          type: "array",
          description:
            "Lines of existing test files that the asked change makes wrong, so they have to change. One entry per line. Empty if none. The person approves them with the plan, and no other existing test line can be changed or removed",
          items: {
            type: "object",
            properties: {
              file: { type: "string", description: "Relative path of the existing test file" },
              line: { type: "integer", description: "Line number, as read_file shows it" },
              text: { type: "string", description: "The line as it is now" },
              expect: { type: "string", description: "What it should expect after the change" },
            },
            required: ["file", "line", "text", "expect"],
          },
        },
        dependencyChanges: {
          type: "array",
          description:
            "Lines to change in the files that list the project's dependencies (see the prompt for which those are). One entry per line. Empty if none. The person approves them with the plan; they are written and installed before the code changes, and no other line of those files can be changed by hand",
          items: {
            type: "object",
            properties: {
              file: { type: "string", description: "Relative path" },
              line: { type: "integer", description: "Line number, as read_file shows it" },
              text: { type: "string", description: "The line exactly as it is now, indentation included" },
              after: { type: "string", description: 'What takes its place. To add a line: this line and the new one, on two lines. To remove it: ""' },
              why: { type: "string", description: "Why, in one line" },
            },
            required: ["file", "line", "text", "after", "why"],
          },
        },
        requirements: {
          type: "array",
          description: "One entry per numbered requirement of the ticket: the expectedBehaviour example that shows it, or the question or decision that raises it (each list numbered from 1); for one that asks only for documentation, the file under filesToEdit that will meet it. Required when requirements are listed",
          items: {
            type: "object",
            properties: {
              requirement: { type: "integer" },
              example: { type: "integer" },
              question: { type: "integer" },
              decision: { type: "integer" },
              file: { type: "string", description: 'Documentation only: a file listed under filesToEdit, with "nothing to test" in testedBy' },
            },
            required: ["requirement"],
          },
        },
      },
      required: ["summary", "expectedBehaviour", "risk"],
    },
  },
];

// gpt-6.2-sol answered every check "placeholder" after two reads and passed (row 105, PR #46 eeed139f); of 3,034 stored verdicts only that one repeated a text and none was under 15 characters. 8 still lets a bare file and line through.
const MIN_EVIDENCE_CHARS = 8;

/** Why a verdict says nothing about the diff, or "": evidence too short to name anything, or one text given for every answer. */
export const emptyEvidence = (args: Pick<z.infer<typeof ARGS.verdict>, "requirements"> & Record<string, unknown>) => {
  const evidence = [
    ...Object.keys(REVIEW_CHECKS).map((name) => (args[name] as { evidence: string }).evidence),
    ...args.requirements.map((answer) => answer.evidence),
  ].map((text) => text.trim());
  if (evidence.some((text) => text.length < MIN_EVIDENCE_CHARS))
    return `Every answer needs its evidence: the file and line, the test, or the search you ran (at least ${MIN_EVIDENCE_CHARS} characters). Call verdict again.`;
  if (new Set(evidence.map((text) => text.toLowerCase())).size === 1)
    return "Every answer gives the same evidence. Give each answer its own: the file and line, the test, or the search you ran. Call verdict again.";
  return "";
};

/**
 * Turns the reviewer's answers into the decision, so a reviewer that finds
 * a problem cannot still approve: any "no" or listed issue rejects.
 */
const decideReview = (args: z.infer<typeof ARGS.verdict>, stated: string[] = [], testsOnlyChange = false): ReviewVerdict => {
  const { issues, suggestions, summary, missingTests, requirements, ...checks } = args;
  const failedChecks = Object.entries(checks)
    .filter(([, check]) => check.answer === "no")
    .map(([name, check]) => `${REVIEW_CHECKS[name as keyof typeof REVIEW_CHECKS].question} No: ${check.evidence}`);
  // Checked here, not trusted: a reviewer could otherwise wave through a change that left the faulty code alone.
  if (checks.sourceChanged.answer === "not needed" && !testsOnlyChange)
    failedChecks.unshift(
      `${REVIEW_CHECKS.sourceChanged.question} Answered "not needed", which holds only when the approved plan and the diff change test files alone, or a follow-up round that answers only people's requests does: ${checks.sourceChanged.evidence}`,
    );
  // An unanswered requirement fails closed, like a missing verdict.
  const unmetRequirements = stated.flatMap((requirement, index) => {
    const answer = requirements.find((entry) => entry.requirement === index + 1);
    if (!answer) return [`The ticket's requirement ${index + 1} ("${requirement}") was not checked.`];
    return answer.answer === "no" ? [`The ticket requires "${requirement}". No: ${answer.evidence}`] : [];
  });
  const problems = [...failedChecks, ...unmetRequirements, ...issues.map((issue) => issue.trim()).filter(Boolean)];
  const remarks = suggestions.map((remark) => remark.trim()).filter(Boolean);
  const approved = problems.length === 0;
  const noTo = Object.entries(checks).filter(([, check]) => check.answer === "no").map(([name]) => name);
  // Only test checks said no; a refused "not needed" (one more failed check) and a failed requirement count against the code.
  const testsOnly = noTo.length > 0 && noTo.every((name) => TEST_CHECKS.has(name)) && failedChecks.length === noTo.length && !unmetRequirements.length;
  // A code problem can stand among the issues while only a test check says no (0da4fa9d: legacy versions in the wrong order).
  const nothingBesidesTests = testsOnly && problems.length === failedChecks.length;
  return { approved, issues: problems, suggestions: remarks, summary, checks, ...(approved ? {} : { missingTests, testsOnly, nothingBesidesTests }) };
};

const completed = (output: string): ToolOutcome => ({ status: "COMPLETED", output });
const denied = (output: string): ToolOutcome => ({ status: "DENIED", output });
const failed = (output: string): ToolOutcome => ({ status: "FAILED", output });

const limit = (ctx: ToolContext, name: keyof ToolOutputLimits) => ctx.limits?.[name] ?? TOOL_OUTPUT_DEFAULTS[name];

/**
 * Caps output. File and search results keep the start; command output keeps
 * the start and the end (where errors are), half each.
 */
const cap = (ctx: ToolContext, text: string, keep: "head" | "ends" = "head") => {
  const max = limit(ctx, "maxOutputChars");
  if (text.length <= max) return text;
  if (keep === "head") return `${text.slice(0, max)}\n[output truncated: ${text.length} characters, showing the first ${max}]`;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n[output truncated: ${text.length} characters, showing the first and last ${half}]\n${text.slice(-half)}`;
};

/** Applies the path rules shared by every file tool; a string is a denial. */
const checkPath = (ctx: ToolContext, filePath: string) => {
  const resolved = resolveInsideRoot(ctx.root, filePath);
  if (!resolved) return `Path "${filePath}" is outside the repository.`;
  if (isGitPath(resolved.relativePath)) return "Git metadata (.git) is off limits.";
  if (findSymlink(ctx.root, resolved.relativePath))
    return `Path "${filePath}" goes through a symbolic link, which is not allowed.`;
  return resolved;
};

const isBinary = (buffer: Buffer) => buffer.subarray(0, 8000).includes(0);

/** Files below `dir` (relative paths), skipping build output and symlinks. */
const walk = (ctx: ToolContext, dir: string, limit: number) => {
  const files: string[] = [];
  let truncated = false;
  const visit = (relativeDir: string) => {
    const entries = fs
      .readdirSync(path.join(ctx.root, relativeDir), { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= limit) {
        truncated = true;
        return;
      }
      const relative = relativeDir === "." ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) visit(relative);
      } else if (entry.isFile()) {
        files.push(relative);
      }
    }
  };
  visit(dir);
  return { files, truncated };
};

const listFiles = (ctx: ToolContext, args: z.infer<typeof ARGS.list_files>) => {
  const target = checkPath(ctx, args.path || ".");
  if (typeof target === "string") return denied(target);
  if (!fs.existsSync(target.fullPath) || !fs.statSync(target.fullPath).isDirectory())
    return failed(`"${args.path}" is not a directory.`);
  const { files, truncated } = walk(ctx, target.relativePath || ".", MAX_LIST_ENTRIES);
  const note = truncated ? `\n[only the first ${MAX_LIST_ENTRIES} files are listed; list a subdirectory]` : "";
  return completed(cap(ctx, `${files.join("\n") || "(no files)"}${note}`));
};

const readFile = (ctx: ToolContext, args: z.infer<typeof ARGS.read_file>) => {
  const target = checkPath(ctx, args.path);
  if (typeof target === "string") return denied(target);
  if (!fs.existsSync(target.fullPath) || !fs.statSync(target.fullPath).isFile())
    return failed(`File "${args.path}" does not exist.`);
  if (fs.statSync(target.fullPath).size > MAX_READ_BYTES)
    return failed(`File "${args.path}" is too large to read.`);
  const buffer = fs.readFileSync(target.fullPath);
  if (isBinary(buffer)) return failed(`File "${args.path}" is binary.`);

  const lines = buffer.toString("utf8").split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const start = args.startLine ?? 1;
  if (start > lines.length) return failed(`"${args.path}" has only ${lines.length} lines.`);
  const end = Math.min(args.endLine ?? lines.length, lines.length, start + limit(ctx, "maxReadLines") - 1);
  const body = lines
    .slice(start - 1, end)
    // A tab, as `cat -n` does: with "12: " models copied the space into edit_file's oldText.
    .map((line, index) => `${start + index}\t${line}`)
    .join("\n");
  const more = end < lines.length ? `\n[more: lines ${end + 1}-${lines.length}; call read_file with startLine ${end + 1}]` : "";
  return completed(cap(ctx, `${target.relativePath} (lines ${start}-${end} of ${lines.length})\n${body}${more}`));
};

const searchCode = (ctx: ToolContext, args: z.infer<typeof ARGS.search_code>) => {
  const target = checkPath(ctx, args.path || ".");
  if (typeof target === "string") return denied(target);
  if (!fs.existsSync(target.fullPath)) return failed(`"${args.path}" does not exist.`);
  // A file is searched on its own: refusing one cost 89 steps in one catch2 batch (2026-11-15).
  const files = fs.statSync(target.fullPath).isFile()
    ? [target.relativePath]
    : walk(ctx, target.relativePath || ".", Number.MAX_SAFE_INTEGER).files;
  const query = args.query.toLowerCase();
  const matches: string[] = [];
  for (const file of files) {
    const fullPath = path.join(ctx.root, file);
    if (fs.statSync(fullPath).size > MAX_SEARCH_FILE_BYTES) continue;
    const buffer = fs.readFileSync(fullPath);
    if (isBinary(buffer)) continue;
    const lines = buffer.toString("utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      if (!lines[index].toLowerCase().includes(query)) continue;
      matches.push(`${file}:${index + 1}: ${lines[index].trim().slice(0, MAX_MATCH_LINE_CHARS)}`);
      if (matches.length >= MAX_SEARCH_MATCHES)
        return completed(cap(ctx, `${matches.join("\n")}\n[stopped at ${MAX_SEARCH_MATCHES} matches; narrow the query or path]`));
    }
  }
  return completed(cap(ctx, matches.join("\n") || `No matches for "${args.query}".`));
};

const editFile = async (ctx: ToolContext, args: z.infer<typeof ARGS.edit_file>) => {
  const target = checkPath(ctx, args.path);
  if (typeof target === "string") return denied(target);
  const file = target.relativePath;
  if (ctx.dependencyFile?.(file))
    return denied(
      `"${file}" lists the project's dependencies: only lines approved with the plan can change in it, and those are written and installed before you start. If the ticket cannot be done without another package or version, call finish with status blocked and name it.`,
    );
  if (isProtectedPath(file, ctx.protectedPaths))
    return denied(`"${file}" is protected and cannot be changed. Protected: ${ctx.protectedPaths.join(", ")}.`);
  const exists = fs.existsSync(target.fullPath);
  if (exists && !fs.statSync(target.fullPath).isFile()) return failed(`"${file}" is not a file.`);
  const testFile = ctx.isTestFile(file);
  const unplanned = ctx.plannedFiles && checkPlannedFiles([file], ctx.plannedFiles, ctx.isTestFile);
  if (unplanned) return denied(unplanned);
  if (!testFile && !ctx.reproduction.shown && !ctx.reproduction.skipped && !ctx.reproduction.notRequiredFor)
    return denied(
      "Show the problem before changing code: add a test, in the project's test file for that code or in a new one when there is none, that calls the existing code the ticket is about and expects what the ticket asks for, then run it with run_check or run_command and see it fail. If no test can show this change (for example documentation or configuration only), call skip_reproduction with the reason. If the ticket should not be done at all, call finish with status blocked and the reason.",
    );

  if (!testFile && ctx.behaviour && !ctx.behaviour.recorded && !ctx.behaviour.open && !ctx.reproduction.skipped)
    return denied(
      `Record what the code does today before changing it: ${RECORD_FIRST} If no test can show it, call skip_reproduction with the reason.`,
    );

  let content: string;
  if (args.oldText === "") {
    if (exists) return failed(`"${file}" already exists; pass the text to replace as oldText.`);
    content = args.newText;
  } else {
    if (!exists) return failed(`File "${file}" does not exist; pass an empty oldText to create it.`);
    const current = fs.readFileSync(target.fullPath, "utf8");
    // Models write \n; keep a CRLF file's line endings intact.
    const crlf = current.includes("\r\n") && !args.oldText.includes("\r\n");
    const oldText = crlf ? args.oldText.replace(/\n/g, "\r\n") : args.oldText;
    const newText = crlf ? args.newText.replace(/\n/g, "\r\n") : args.newText;
    const occurrences = current.split(oldText).length - 1;
    if (occurrences === 0) return failed(`oldText was not found in "${file}". Read the file and copy the text exactly.`);
    if (occurrences > 1)
      return failed(`oldText appears ${occurrences} times in "${file}"; include more surrounding lines so it is unique.`);
    content = current.replace(oldText, () => newText);
  }
  if (exists && testFile && ctx.isBaseFile(file)) {
    const base = ctx.baseContent ? await ctx.baseContent(file) : fs.readFileSync(target.fullPath, "utf8");
    const locked = withoutApprovedLines(base, file, ctx.approvedTestLines ?? []);
    if (!onlyAddsLines(locked, content)) {
      const lost = droppedLine(locked, fs.readFileSync(target.fullPath, "utf8"), content);
      return denied(
        `"${file}" is an existing test file: you may add lines to it (for example to add your new test to the project's list of tests), but the lines it had before your change cannot be changed or removed, except those the approved plan lists under testsToChange.${lost ? ` This edit changes or removes line ${lost.line}, ${lost.text.trim() ? `"${lost.text.slice(0, 200)}"` : "a blank line"}: keep that line exactly as it is and make the edit in this file again.` : ""} Add whole new tests on new lines, and an import on its own line; do not extend a line, list or table row that is already there. Only if that cannot work in this file, use a new test file.`,
      );
    }
  }
  const recorded = ctx.behaviour?.recorded;
  if (recorded && recorded.files[file] !== undefined) {
    const locked = await codeChanged(ctx);
    // Only what was recorded is locked: tests added since are the agent's to tidy (go/06: refused lining up its own new
    // table). Or against the file as it is, as a formatter may have re-spaced it since it was recorded.
    const loses = !onlyAddsLines(recorded.files[file], content) && !(locked && exists && onlyAddsLines(fs.readFileSync(target.fullPath, "utf8"), content));
    if (locked && loses)
      return denied(
        `"${file}" holds tests that passed on the code before your change: their lines cannot be changed or removed, only the tests you added since. If a test you add needs another import, add it as a new line next to the others. If one of the recorded tests fails now, your change altered a result that must stay as it was. Fix the change, not the test. If the ticket asks for that result to change, or the test uses a name your change removes, put the code back, correct the test and see it pass again first.`,
      );
    // The code is still as it was: the test may be corrected, and must be seen to pass again. All of it, as a
    // command kept from the old version would be run by verification and fail there.
    if (loses && ctx.behaviour) ctx.behaviour.recorded = undefined;
  }
  const maxFileBytes = ctx.limits?.maxFileBytes ?? config.generatedCodeMaxFileBytes;
  if (Buffer.byteLength(content, "utf8") > maxFileBytes)
    return denied(`The result would exceed the ${maxFileBytes}-byte file limit.`);

  const write = () => {
    fs.mkdirSync(path.dirname(target.fullPath), { recursive: true });
    fs.writeFileSync(target.fullPath, content);
  };
  try {
    write();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((code !== "EACCES" && code !== "EPERM") || !ctx.reclaimPaths) throw error;
    // The file, or the folder a new one goes in, was written by a container as root.
    let folder = path.posix.dirname(file);
    while (folder !== "." && !fs.existsSync(path.join(ctx.root, folder))) folder = path.posix.dirname(folder);
    if (!(await ctx.reclaimPaths(exists ? [folder, file] : [folder]))) throw error;
    write();
  }
  if (testFile) ctx.reproduction.newTest = true;
  ctx.reproduction.checked = false;
  return completed(exists ? `Edited ${file}.` : `Created ${file}.`);
};

const RECORD_FIRST =
  'in the project\'s test file for that code, or in a new one when there is none, write tests of the results that must stay the same (the plan\'s "after the change still" examples), calling the code as it is now, then see them pass with run_check, or with a run_command command that names the test file. Expect what the code gives now, even where the plan says something else.';

/** Code that was there before and is not as it was. A new file is not: a test command can leave one (a cache folder), and verification's run on the old code has none of them. */
const changedCode = async (ctx: ToolContext) => ((await ctx.changedFiles?.()) ?? []).filter((file) => !ctx.isTestFile(file) && ctx.isBaseFile(file));
const codeChanged = async (ctx: ToolContext) => (await changedCode(ctx)).length > 0;

/** What the change added to an existing test file; a file the project already had is no evidence by itself. */
const linesAdded = async (ctx: ToolContext, file: string) => {
  const target = path.join(ctx.root, file);
  return fs.existsSync(target) && fs.statSync(target).isFile() ? addedLines((await ctx.baseContent?.(file)) ?? "", fs.readFileSync(target, "utf8")) : [];
};

/**
 * Keeps new tests that pass while no code has changed, and says so in the output. A command counts for the
 * test files it names; a check runs them all.
 * shortcut: a command can name a test file and pass without running it (`cat`); verification repeats it, and the
 * reviewer reads the command. Reading the test runner's output would need a rule per language.
 */
const noteBehaviour = async (ctx: ToolContext, result: SandboxResult, ran: { command?: string; check?: string }, again: () => Promise<SandboxResult>) => {
  const { behaviour } = ctx;
  if (!behaviour || behaviour.open || ctx.reproduction.skipped || result.timedOut) return "";
  const testFiles = (await ctx.changedTestFiles?.()) ?? [];
  const added: string[] = [];
  const planned: string[] = [];
  for (const file of testFiles) {
    if (!ctx.isBaseFile(file)) added.push(file);
    else if (!(await linesAdded(ctx, file)).length) continue;
    // Its recorded copy would hold the line the plan replaces, and fail the right change.
    else if (ctx.approvedTestLines?.some((change) => change.file === file)) planned.push(file);
    else added.push(file);
  }
  if (!added.length)
    return !planned.length || behaviour.recorded || (await changedCode(ctx)).length
      ? ""
      : `\n[Not recorded as today's behaviour: the approved plan changes lines of ${planned.join(", ")}, so it cannot run the same on both codes. Put the tests of what must stay the same in another test file.]`;
  const code = await changedCode(ctx);
  if (code.length)
    return behaviour.recorded
      ? ""
      : `\n[Not recorded as today's behaviour: files other than tests are already changed (${code.slice(0, 5).join(", ")}). Put them back as they were and run the tests again.]`;
  // Red before the change, so it cannot turn green for a right test either.
  if (result.exitCode !== 0 && ran.check !== undefined && ctx.failingBefore?.[ran.check] !== undefined)
    return behaviour.recorded ? "" : "\n[Not recorded as today's behaviour: this check failed before you wrote anything, so it says nothing about your test. Run only your new test, with a run_command command that names its file.]";
  if (result.exitCode !== 0)
    return "\n[This ran on the code as it is now. A test of a result that must stay the same has to pass here: if it fails, its expected value is wrong, so expect what the code gives. If tests that were in that file before fail too, or cannot run here, put yours in a new test file. A test of code that does not exist yet comes after the change.]";
  const files = ran.command === undefined ? added : added.filter((file) => namesFile(file, ran.command as string));
  if (!files.length)
    return behaviour.recorded ? "" : "\n[Not recorded as today's behaviour: this command does not name the test file you added to. Use one that does, or run_check.]";
  if (await passesSpoiled(ctx, files, again))
    return behaviour.recorded
      ? ""
      : `\n[Not recorded as today's behaviour: this still passes when ${files.join(", ")} holds text that is not code, so it does not show that your tests pass. Run them with a command that names the file and exits with an error when a test fails: nothing after the tests that hides their exit code, such as "; tail".]`;
  const kept = behaviour.recorded ?? { files: {}, beside: {}, commands: [], checks: [] };
  // A deleted test file is in the change too, and has no text.
  const text = (file: string) => (fs.existsSync(path.join(ctx.root, file)) ? fs.readFileSync(path.join(ctx.root, file), "utf8") : undefined);
  for (const file of files) kept.files[file] = text(file) ?? "";
  kept.beside = Object.fromEntries(testFiles.filter((file) => kept.files[file] === undefined && text(file) !== undefined).map((file) => [file, text(file) as string]));
  if (ran.command !== undefined && !kept.commands.includes(ran.command)) kept.commands.push(ran.command);
  if (ran.check !== undefined && !kept.checks.includes(ran.check)) kept.checks.push(ran.check);
  behaviour.recorded = kept;
  return `\n[Recorded: ${files.join(", ")} passes on the code as it is now, so you can change the code. Verification runs it again on the old code and on your change, each in a new container with only the repository's files, and it must pass on both.]`;
};

/**
 * Whether a run still passes when the tests it should run are not code: it read the file (`tail`), hid the tests' exit
 * code (`; tail log`) or left the file out. d3ed414e: such a command was recorded, failed in verification's container,
 * and a finished change was deleted for it. A command that writes the file itself cannot be judged this way.
 */
const SPOILED = '@@ this is not code @@ ((( "\n';
const passesSpoiled = async (ctx: ToolContext, files: string[], again: () => Promise<SandboxResult>) => {
  const present = files.map((file) => path.join(ctx.root, file)).filter((file) => fs.existsSync(file));
  if (!ctx.asItIsNow || !present.length) return false;
  return ctx.asItIsNow(async () => {
    await ctx.reclaimPaths?.(files.filter((file) => fs.existsSync(path.join(ctx.root, file))));
    for (const file of present) fs.writeFileSync(file, SPOILED);
    const result = await again();
    const judged = present.every((file) => fs.existsSync(file) && fs.readFileSync(file, "utf8") === SPOILED);
    return judged && result.exitCode === 0 && !result.timedOut;
  });
};

/** What a shell exits with when the program is missing or may not be run, in any language. */
const COULD_NOT_START = [126, 127];

/** A failing run after a new test was written opens the gate; says so in the output. A timeout shows nothing, and neither does a command that could not start. */
const noteReproduction = (ctx: ToolContext, result: SandboxResult, command?: string) => {
  if (ctx.reproduction.shown || !ctx.reproduction.newTest || result.exitCode === 0) return "";
  if (result.timedOut)
    return "\n[A run that times out shows nothing about the ticket: your test probably hangs, for example on a server, connection or timer it leaves open. Make the test finish, then run it again.]";
  // `git diff` in a sandbox without git was taken for the test (row 131: 29 of 284 commands on refactors and features).
  if (COULD_NOT_START.includes(result.exitCode))
    return ctx.reproduction.notRequiredFor
      ? ""
      : "\n[This shows nothing about the ticket: a program it needs is missing or may not be run. Run your new test with a command that works here.]";
  ctx.reproduction.shown = true;
  if (command) ctx.reproduction.command = command;
  if (ctx.reproduction.notRequiredFor)
    return command
      ? "\n[This command is run again, on its own in a new container, to verify your change: it must exit 0 once the change is right, and build whatever it needs itself.]"
      : "";
  return `\n[The failing test shows the problem; you can now change the code. Make sure it fails for the reason the ticket describes, then fix the wrong value where it comes from, not only in the code your test calls.${command ? " This command is run again, on its own in a new container, to verify your change: it must exit 0 once the change is right, and build whatever it needs itself." : ""}]`;
};

/**
 * The agent's test command is replayed by verification, so finish(done) waits
 * until the agent has seen it pass. A command that can never pass (built
 * outside the project's build, a shell error, a test meant to report failures:
 * catch2-2723) blocked correct fixes; after one refusal the agent's last
 * passing command takes its place, and the reviewer is told.
 * Where no test has to fail first, the command may be no test at all: a look
 * inside a library cost a09d14a8 a whole attempt. With a project check passed
 * since the last edit it is then not held; in 79 such refusals the question
 * never found a failing test (row 131).
 */
const unconfirmedTest = (ctx: ToolContext) => {
  const state = ctx.reproduction;
  if (!state.command || state.confirmed) return "";
  if (state.notRequiredFor && state.checked && !state.passed?.includes(state.command)) {
    state.notHeld = state.command;
    state.command = undefined;
    return "";
  }
  if (state.asked && state.lastPassed) {
    state.replaced = state.command;
    state.command = state.lastPassed;
    state.confirmed = true;
    return "";
  }
  state.asked = true;
  return `Not finished: the command that runs your new test has not passed since your change, and it is run again to verify the change:\n${state.command.slice(0, 500)}\nRun it again and see it pass. If that command cannot pass on a correct change (it does not build or run the test the way the project does, the shell rejects it, or it exits non-zero when the test behaves as expected), run your test with one command that exits 0 only when the test passes, through the project's own build and test commands where it has them. The last command you run before calling finish again must be that command and must pass: it is the one verification runs. Verification runs it on its own in a new container, after the project's checks: only the repository's files are still there, so anything your earlier commands left elsewhere (for example a program built in /tmp) is gone. The command must build what it needs itself. If the change cannot be made to pass, call finish with status blocked.`;
};

/** A recorded test file that was renamed or removed proves nothing: said now, not after a whole attempt (go/06, 2 of 40 attempts). */
const missingRecordedFile = (ctx: ToolContext) => {
  const { behaviour } = ctx;
  if (!behaviour?.recorded || behaviour.askedForFile) return "";
  const gone = Object.keys(behaviour.recorded.files).filter((file) => !fs.existsSync(path.join(ctx.root, file)));
  if (!gone.length) return "";
  behaviour.askedForFile = true;
  return `Not finished: ${gone.join(", ")} held the tests that passed before your change, and verification runs them again from that file, but it is gone. Put it back under the same name (if you renamed it, rename it back), run the tests, then call finish again.`;
};

/** A feature's new behaviour has a test, since no failing one was asked for first. A round that changed nothing has nothing to test. */
const missingNewTest = async (ctx: ToolContext) => {
  if (!ctx.needsNewTest || ctx.reproduction.skipped) return "";
  const changed = (await ctx.changedFiles?.()) ?? [];
  if (!changed.length || changed.some((file) => ctx.isTestFile(file))) return "";
  return "Not finished: this ticket adds behaviour and no test checks it. Add tests for the cases the ticket and the plan name, on new lines of the test file that covers that code or in a new one when none does, run them, then call finish again. If no test can show this change, call skip_reproduction with the reason first.";
};

/** The run's new and changed test files' text, joined. */
const changedTestText = async (ctx: ToolContext) => {
  const contents: string[] = [];
  for (const file of (await ctx.changedTestFiles?.()) ?? []) {
    const target = checkPath(ctx, file);
    if (typeof target !== "string" && fs.existsSync(target.fullPath) && fs.statSync(target.fullPath).isFile())
      contents.push(fs.readFileSync(target.fullPath, "utf8"));
  }
  return contents.join("\n");
};

/**
 * "fixed" needs a test of the round's that verification then runs on the base and with the change: that,
 * not what this attempt saw, shows it (an attempt on a kept change saw only passing tests, row 101).
 */
const answerFinding = async (ctx: ToolContext, args: z.infer<typeof ARGS.answer_finding>) => {
  const finding = ctx.findings?.find((candidate) => candidate.number === args.feedback);
  if (!finding)
    return failed(`Feedback ${args.feedback} is not a finding from a review bot. Findings in this round: ${(ctx.findings ?? []).map((candidate) => candidate.number).join(", ") || "none"}.`);
  // Round 3 on PR #38 answered "not_changed" to two findings its own kept change fixed (row 101).
  if (args.verdict === "not_changed" && finding.location && ctx.changedLines && touchesFinding(await ctx.changedLines(finding.location.path), finding.location))
    return failed(`Your change edits the code this finding names (${describeLocation(finding.location)}), so it is not "not_changed". Answer "fixed" with the test that fails without your change, or "needs_decision".`);
  if (args.verdict === "fixed") {
    if (!args.test) return failed('A "fixed" answer names the test that showed the finding (test).');
    if (!(await changedTestText(ctx)).includes(args.test))
      return failed(`No new or changed test file of this round contains "${args.test}". Name the test as it is written in its file.`);
    // A command that runs a whole class passes the check on another test's failure (dynamic-csv PR #38, twice, 2026-11-26).
    if (!args.command?.includes(args.test))
      return failed(`A "fixed" answer gives the command that runs only the test "${args.test}" (command), with the test's name in it. Verification runs it without your change, where it must fail, and with it, where it must pass.`);
  }
  finding.answer = { verdict: args.verdict, reason: args.reason, ...(args.verdict === "fixed" ? { test: args.test, command: args.command } : {}) };
  return completed(`Recorded: Feedback ${args.feedback} ${args.verdict.replace("_", " ")}.`);
};

/** The changed test files' text, of a file the project already had only what was added: its old tests may name the case already. */
const addedTestText = async (ctx: ToolContext) => {
  const files = ((await ctx.changedTestFiles?.()) ?? []).filter((file) => typeof checkPath(ctx, file) !== "string");
  const texts = await Promise.all(files.map((file) => (ctx.isBaseFile(file) || !fs.existsSync(path.join(ctx.root, file)) ? linesAdded(ctx, file) : [fs.readFileSync(path.join(ctx.root, file), "utf8")])));
  return texts.flat().join("\n");
};

/** Words, not the exact text: a test of `Reader.read()` says `reader.read()` (dynamic-csv, 8fd85149, whose agent copied a good test twice). */
const usesName = (text: string, words: Set<string>, name: string) => {
  const parts = name.match(WORD) ?? [];
  return text.includes(name) || (parts.length > 0 && parts.every((part) => words.has(part)));
};
const WORD = /[\p{L}\p{N}_]+/gu;

/** Whether the file has the test, or each of two joined by "and" (7eade11b); Go shows a subtest's spaces as underscores (f8cdfea1). */
const hasTest = (text: string, name: string) => {
  const words = new Set([...(text.match(WORD) ?? []), ...(name.match(WORD) ?? []).filter((word) => word.includes("_") && text.includes(word.replace(/_/g, " ")))]);
  return [[name], name.split(/\s+and\s+/)].some((names) => names.every((one) => usesName(text, words, one)));
};

/** What is wrong with the agent's answer for one case; "" when it names a test that is there, or gives a reason. */
const caseProblem = (ctx: ToolContext, answer: z.infer<typeof CASE_ANSWER> | undefined) => {
  if (!answer?.test) return answer?.reason ? "" : "name the test that checks it, or give the reason there is none";
  if (!answer.file) return `say which file "${answer.test}" is in`;
  const target = checkPath(ctx, answer.file);
  if (typeof target === "string") return target;
  if (!fs.existsSync(target.fullPath) || !fs.statSync(target.fullPath).isFile()) return `there is no file "${answer.file}"`;
  const text = fs.readFileSync(target.fullPath, "utf8");
  // Any file, not only test files: some languages keep tests beside the code.
  return hasTest(text, answer.test) ? "" : `"${answer.file}" has no test "${answer.test}"`;
};

/**
 * finish(done) accounts for every case: the test that checks it, or why there is none. In 226 of the 341 reviews that
 * rejected a change in December 2026 an untested case was the only main code check that failed. Refused once, with
 * every gap together; then the run goes on and the reviewer reads the list, so a model that cannot fill it in never gets stuck.
 */
const accountForCases = async (ctx: ToolContext, given: unknown[]) => {
  const cases = ctx.cases;
  // A finish that changed nothing has no tests to name.
  if (!cases?.list.length || (ctx.changedFiles && !(await ctx.changedFiles()).length)) return "";
  const answers = new Map(given.flatMap((entry) => {
    const { data } = CASE_ANSWER.safeParse(entry);
    return data ? [[data.case, data] as const] : [];
  }));
  const added = await addedTestText(ctx);
  const words = new Set(added.match(WORD));
  const gaps: string[] = [];
  const report = cases.list.map((item, index) => {
    const answer = answers.get(index + 1);
    const problem = caseProblem(ctx, answer);
    const line = `${index + 1}. ${item.text.slice(0, MAX_CASE_CHARS)}`;
    if (problem) gaps.push(`${line}\n   -> ${problem}`);
    // Names, not coverage, so a note and no refusal: good tests reach code without naming it (8fd85149).
    const unnamed = (item.mustReach ?? []).filter((name) => !usesName(added, words, name));
    return [
      `${line}\n   -> ${problem ? `not accounted for: ${problem}` : answer?.test ? `test "${answer.test}" in ${answer.file}${answer.reason ? `; the agent adds: ${answer.reason}` : ""}` : `no test: ${answer?.reason}`}`,
      ...(unnamed.length ? [`   Asked for by the last review, and no added test names ${unnamed.join(", ")}: check whether one reaches it through other code.`] : []),
    ].join("\n");
  });
  if (gaps.length && !cases.refused) {
    cases.refused = true;
    return `Not finished: these cases are not accounted for:\n${gaps.join("\n")}\nCall finish again with one entry in cases for every numbered case, the ones not listed here too. Where a test already checks a case, one the project had before included, name it: do not write a copy. Where none does, write it and see it pass first. Where no test can show a case, give the reason.`;
  }
  cases.report = `The agent's list of cases (its claim, not proof):\n${report.join("\n")}`;
  return "";
};

const runCheck = async (ctx: ToolContext, args: z.infer<typeof ARGS.run_check>) => {
  if (!ctx.checkScripts.includes(args.check))
    return denied(`"${args.check}" is not an available check. Available: ${ctx.checkScripts.join(", ") || "none"}.`);
  const result = await ctx.runCheck(args.check);
  ctx.reproduction.checked = result.exitCode === 0 && !result.timedOut;
  const before = ctx.failingBefore?.[args.check];
  const note =
    noteReproduction(ctx, result) +
    (await noteBehaviour(ctx, result, { check: args.check }, () => ctx.runCheck(args.check))) +
    (before === undefined
      ? ""
      : `\n[This check already failed before your change, on the unmodified code. Only failures that were not there before come from your change. The end of that earlier output:]\n${before.slice(-1500)}`);
  return completed(cap(ctx, `${args.check} check: ${verdict(result, checkTimeoutSeconds(ctx) * 1000)}\n${result.output.trim()}`, "ends") + note);
};

const verdict = (result: SandboxResult, timeoutMs: number) =>
  result.timedOut
    ? `TIMED OUT after ${timeoutMs / 1000}s`
    : result.exitCode === 0
      ? "PASSED"
      : `FAILED (exit code ${result.exitCode})`;

/** The repository's time limit for one check or command, in seconds. */
const checkTimeoutSeconds = (ctx: ToolContext) => ctx.limits?.checkTimeoutSeconds ?? CHECK_TIMEOUT_MS / 1000;

const runCommand = async (ctx: ToolContext, args: z.infer<typeof ARGS.run_command>) => {
  const most = checkTimeoutSeconds(ctx);
  if (args.timeoutSeconds && args.timeoutSeconds > most)
    return failed(`Invalid arguments for run_command: timeoutSeconds must be at most ${most}.`);
  const timeoutMs = (args.timeoutSeconds ?? most) * 1000;
  const result = await ctx.runCommand(args.command, timeoutMs);
  const note = noteReproduction(ctx, result, args.command) + (await noteBehaviour(ctx, result, { command: args.command }, () => ctx.runCommand(args.command, timeoutMs)));
  const passed = result.exitCode === 0 && !result.timedOut;
  ctx.reproduction.lastPassed = passed ? args.command : undefined;
  if (passed) ctx.reproduction.passed = [...(ctx.reproduction.passed ?? []).filter((command) => command !== args.command), args.command];
  if (args.command === ctx.reproduction.command) ctx.reproduction.confirmed = passed;
  return completed(cap(ctx, `$ ${args.command}\n${verdict(result, timeoutMs)}\n${result.output.trim()}`, "ends") + note);
};

/** As many as verification repeats: each takes two more containers. */
const MAX_COMPARISONS = 3;

const compareVersions = async (ctx: ToolContext, args: z.infer<typeof ARGS.compare_versions>) => {
  const old = ctx.oldVersion;
  if (!old) return failed("The old version is not available in this run.");
  if (args.command === undefined) {
    old.notNeeded = args.notNeeded;
    return completed("Noted. The reviewer and the person approving will see your reason.");
  }
  const most = checkTimeoutSeconds(ctx);
  if (args.timeoutSeconds && args.timeoutSeconds > most)
    return failed(`Invalid arguments for compare_versions: timeoutSeconds must be at most ${most}.`);
  const files: string[] = [];
  for (const file of args.files) {
    const target = checkPath(ctx, file);
    if (typeof target === "string") return denied(target);
    if (!fs.existsSync(target.fullPath) || !fs.statSync(target.fullPath).isFile()) return failed(`There is no file "${file}".`);
    // The old side must stay the old code, or the comparison says nothing.
    if (ctx.isBaseFile(target.relativePath) && !ctx.isTestFile(target.relativePath))
      return denied(`"${file}" is a source file the project already had: the old version keeps its own. List only test files and new files.`);
    files.push(target.relativePath);
  }
  const timeoutMs = (args.timeoutSeconds ?? most) * 1000;
  const { old: before, now } = await old.run(args.command, files, timeoutMs);
  const ran = (result: SandboxResult) => result.exitCode === 0 && !result.timedOut;
  const useful = ran(before) || ran(now);
  if (useful) old.made = [...old.made.filter((made) => made.command !== args.command), { command: args.command, files }].slice(-MAX_COMPARISONS);
  const half = { ...ctx, limits: { ...ctx.limits, maxOutputChars: Math.floor(limit(ctx, "maxOutputChars") / 2) } };
  const side = (name: string, result: SandboxResult) => cap(half, `${name}: ${verdict(result, timeoutMs)}\n${result.output.trim()}`, "ends");
  const same = before.exitCode === now.exitCode && before.timedOut === now.timedOut && before.output.trim() === now.output.trim();
  return completed(
    [
      `$ ${args.command}`,
      side("Old version", before),
      side("Your change", now),
      useful ? (same ? "Both gave exactly the same output." : "The outputs are not the same.") : "The command failed on both, so this does not count as a comparison: check that it works on both versions.",
    ].join("\n\n"),
  );
};

/** Once: a run that says nothing changed should have looked, and one that cannot compare must not get stuck. */
const missingComparison = ({ oldVersion: old }: ToolContext) => {
  if (!old || old.asked) return "";
  old.asked = true;
  return old.made.length || old.notNeeded
    ? ""
    : "Not finished: nothing was compared with the old version. Call compare_versions with inputs on which the two versions could give different results, or with notNeeded and the reason, then call finish again.";
};

export const MAX_PLAN_REFUSALS = 2;

const existingTestLine = (ctx: ToolContext, change: TestLineChange) => {
  const target = checkPath(ctx, change.file);
  if (typeof target === "string") return false;
  const file = target.relativePath;
  return (
    file === change.file &&
    ctx.isTestFile(file) &&
    !isProtectedPath(file, ctx.protectedPaths) &&
    fs.existsSync(target.fullPath) &&
    fs.statSync(target.fullPath).isFile() &&
    isLine(fs.readFileSync(target.fullPath, "utf8"), change.line, change.text)
  );
};

/** The planner's answer for one file it plans to change: which tests reach that code today. */
export interface FileTests {
  file: string;
  answer: "tests" | "no test" | "nothing to test" | "not said";
  tests: string[];
}

/** Whether a repository-relative path is a file of the repository, and a test or not. */
const repositoryFile = (ctx: ToolContext, file: string, test: boolean) => {
  const target = checkPath(ctx, file);
  return typeof target !== "string" && target.relativePath === file && ctx.isTestFile(file) === test && fs.existsSync(target.fullPath) && fs.statSync(target.fullPath).isFile();
};

/** One answer per existing file the plan changes; a "tests" answer counts only with real test files (row 127). */
const testsOfFiles = (ctx: ToolContext, files: string[], given: z.infer<typeof ARGS.submit_plan>["testedBy"]): FileTests[] =>
  [...new Set(files)]
    .filter((file) => repositoryFile(ctx, file, false))
    .map((file) => {
      const entry = given.find((candidate) => candidate.file === file);
      const tests = entry?.answer === "tests" ? entry.tests.filter((test) => repositoryFile(ctx, test, true)) : [];
      return { file, answer: !entry || (entry.answer === "tests" && !tests.length) ? "not said" : entry.answer, tests };
    });

/** Why a planned dependency line cannot be written as given, or "". */
const dependencyProblem = (ctx: ToolContext, change: DependencyChange, index: number, all: DependencyChange[]) => {
  const target = checkPath(ctx, change.file);
  if (typeof target === "string" || target.relativePath !== change.file || !ctx.dependencyFile?.(change.file))
    return "a plan cannot change that file as a dependency file";
  if (!fs.existsSync(target.fullPath) || !fs.statSync(target.fullPath).isFile()) return "the file does not exist";
  if (all.findIndex((other) => other.file === change.file && other.line === change.line) !== index) return "that line is listed twice";
  const now = fs.readFileSync(target.fullPath, "utf8").split(/\r?\n/)[change.line - 1];
  if (now === undefined) return "the file has no such line";
  if (now !== change.text) return `that line is now exactly: ${now}`;
  return change.after === change.text ? "it changes nothing" : "";
};

/**
 * A plan maps every stated requirement to one of its examples or questions.
 * Each refusal still carries the plan, with the gaps added as questions, so a
 * planner that runs out of steps leaves them for the person to see. A plan
 * with nothing in it carries none: the plan step tries again instead.
 */
const submitPlan = (ctx: ToolContext, args: z.infer<typeof ARGS.submit_plan>): ToolOutcome => {
  const { requirements: mapping, ...plan } = args;
  const { decisions, unasked } = readDecisions(plan.decisions);
  // c622e020: a documentation requirement had to have an example, and the reviewer then wanted a test of the documentation.
  const untestable = (file: string) => plan.filesToEdit.includes(file) && plan.testedBy.some((entry) => entry.file === file && entry.answer === "nothing to test");
  const covered = (number: number) =>
    mapping.some(
      (entry) =>
        entry.requirement === number &&
        ((entry.example !== undefined && entry.example <= plan.expectedBehaviour.length) ||
          (entry.question !== undefined && entry.question <= plan.questions.length) ||
          (entry.decision !== undefined && entry.decision <= decisions.length) ||
          (!!entry.file && untestable(entry.file))),
    );
  const stated = ctx.requirements?.list ?? [];
  const gaps = stated.map((requirement, index) => ({ requirement, number: index + 1 })).filter(({ number }) => !covered(number));
  // 4bb66909: a plan whose summary was "placeholder" went to the person after two refusals.
  if (stated.length && gaps.length === stated.length && !plan.filesToEdit.length && !plan.questions.length && !plan.decisions.length)
    return failed("Plan not submitted: it names no file to change, asks nothing and covers none of the ticket's requirements. Read the code the ticket is about, then give the whole plan.");
  // A permission to change a test must name a real line of a real test, or it is not shown to the person.
  const wrong = plan.testsToChange.filter((change) => !existingTestLine(ctx, change));
  const max = ctx.limits?.maxTestChangeLines ?? DEFAULT_MAX_TEST_CHANGE_LINES;
  const real = plan.testsToChange.filter((change) => !wrong.includes(change));
  const allowed = real.slice(0, max);
  const testedBy = testsOfFiles(ctx, plan.filesToEdit, plan.testedBy);
  const unsaid = testedBy.filter((entry) => entry.answer === "not said");
  const dependencies = plan.dependencyChanges.map((change, index, all) => ({ change, problem: dependencyProblem(ctx, change, index, all) }));
  const unwritable = dependencies.filter(({ problem }) => problem);
  // What is left out is said, or the run blocks later with no hint that a test was meant to change.
  const dropped = [...wrong, ...real.slice(max)];
  const kept = {
    ...plan,
    testedBy,
    testsToChange: allowed,
    dependencyChanges: dependencies.filter(({ problem }) => !problem).map(({ change }) => change),
    decisions,
    questions: [
      ...plan.questions,
      ...unasked.filter(Boolean),
      ...gaps.map(({ requirement }) => `The ticket says "${requirement}"; this plan does not cover it yet.`),
      ...dropped.map((change) => `I may also need to change ${change.file} line ${change.line} ("${change.text}"), but this plan does not include it, so it cannot change.`),
      ...unwritable.map(({ change }) => `This may also need a dependency line changed (${describeDependencyChange(change)}), but this plan does not include it, so it is not made.`),
    ],
  };
  const problems = [
    unasked.length
      ? `${unasked.length} of the decisions cannot be asked. Each needs a question, two to four options with an answer, and the number of the recommended one, and a plan has at most ${MAX_DECISIONS}: keep those that change the work most.`
      : "",
    gaps.length
      ? `These requirements of the ticket are not mapped to an expectedBehaviour example, a question or a decision:\n${gaps.map(({ requirement, number }) => `${number}. ${requirement}`).join("\n")}\nAdd an example for each, or a question if you think it is wrong or unclear (for one that asks only for documentation, give its file, listed under filesToEdit and with "nothing to test" in testedBy), and list it under requirements (numbers start at 1).`
      : "",
    wrong.length
      ? `These testsToChange entries are not a line of an existing test file:\n${wrong.map((change) => `- ${change.file} line ${change.line}: ${change.text}`).join("\n")}\nRead the file and give the line number and the line exactly as it is now.`
      : "",
    unsaid.length
      ? `testedBy does not say, for ${unsaid.map((entry) => entry.file).join(", ")}, whether an existing test reaches the code you plan to change. Search the tests for the names in it and for its callers, then answer "tests" with the test files (they must exist), "no test", or "nothing to test".`
      : "",
    unwritable.length
      ? `These dependencyChanges entries cannot be made:\n${unwritable.map(({ change, problem }) => `- ${change.file} line ${change.line}: ${problem}`).join("\n")}\nGive one entry per line, with the line exactly as it is now, indentation included.`
      : "",
    real.length > max ? `testsToChange has ${real.length} lines; this repository allows ${max}. List only the lines the ticket itself changes.` : "",
  ].filter(Boolean);
  if (problems.length && ctx.requirements && ctx.requirements.refusals < MAX_PLAN_REFUSALS) {
    ctx.requirements.refusals += 1;
    return { ...failed(`Plan not submitted. ${problems.join("\n")}`), plan: kept };
  }
  // finish ends the loop; the plan is what the caller keeps.
  return { ...completed("Plan submitted."), finish: { status: "done", summary: plan.summary }, plan: kept };
};

/** Runs one tool call. Unknown tools and invalid arguments are FAILED results. */
export const executeTool = async (
  ctx: ToolContext,
  name: string,
  rawArgs: Record<string, unknown>,
  tools: ToolDefinition[] = SANDBOX_TOOLS,
): Promise<ToolOutcome> => {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) return failed(`Unknown tool "${name}". Available: ${tools.map((candidate) => candidate.name).join(", ")}.`);
  // Some models fill in every field and leave the ones they do not use empty: an optional empty text is one not given
  // (compare_versions refused all 241 calls of 12 runs, 2026-12-25). A required one can mean something: edit_file's oldText.
  const required = (tool.parameters.required ?? []) as string[];
  const given = Object.fromEntries(Object.entries(rawArgs).filter(([key, value]) => required.includes(key) || typeof value !== "string" || value.trim()));
  const parsed = ARGS[name as keyof typeof ARGS].safeParse(given);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return failed(`Invalid arguments for ${name}: ${issue.path.join(".") || "input"} ${issue.message}.`);
  }
  try {
    switch (name) {
      case "list_files":
        return listFiles(ctx, parsed.data as z.infer<typeof ARGS.list_files>);
      case "read_file":
        return readFile(ctx, parsed.data as z.infer<typeof ARGS.read_file>);
      case "search_code":
        return searchCode(ctx, parsed.data as z.infer<typeof ARGS.search_code>);
      case "edit_file":
        return await editFile(ctx, parsed.data as z.infer<typeof ARGS.edit_file>);
      case "run_check":
        return await runCheck(ctx, parsed.data as z.infer<typeof ARGS.run_check>);
      case "run_command":
        return await runCommand(ctx, parsed.data as z.infer<typeof ARGS.run_command>);
      case "skip_reproduction":
        ctx.reproduction.skipped = (parsed.data as z.infer<typeof ARGS.skip_reproduction>).reason;
        return completed("Noted. You can change files other than tests now; the reviewer will see your reason.");
      case "compare_versions":
        return await compareVersions(ctx, parsed.data as z.infer<typeof ARGS.compare_versions>);
      case "answer_finding":
        return await answerFinding(ctx, parsed.data as z.infer<typeof ARGS.answer_finding>);
      case "verdict": {
        const empty = emptyEvidence(parsed.data as z.infer<typeof ARGS.verdict>);
        if (empty) return failed(empty);
        const verdict = decideReview(parsed.data as z.infer<typeof ARGS.verdict>, ctx.requirements?.list, ctx.testsOnlyChange);
        // finish ends the loop; the verdict carries the decision.
        return {
          ...completed(`Review ${verdict.approved ? "approved" : "rejected"}.`),
          finish: { status: verdict.approved ? "done" : "blocked", summary: verdict.summary },
          verdict,
        };
      }
      case "submit_plan":
        return submitPlan(ctx, parsed.data as z.infer<typeof ARGS.submit_plan>);
      default: {
        const args = parsed.data as z.infer<typeof ARGS.finish>;
        const refusal = args.status === "done" ? unconfirmedTest(ctx) || missingRecordedFile(ctx) || (await missingNewTest(ctx)) || [await accountForCases(ctx, args.cases), missingComparison(ctx)].filter(Boolean).join("\n\n") : "";
        if (refusal) return failed(refusal);
        const notMet = notMetOf(args.notMet);
        return { ...completed(`Finished (${args.status}).`), finish: { status: args.status, summary: args.summary, ...(notMet.length ? { notMet } : {}) } };
      }
    }
  } catch (error) {
    // Filesystem errors (permissions, races) are results the agent can see,
    // without the host's directory layout.
    const message = error instanceof Error ? error.message : String(error);
    return failed(`${name} failed: ${message.split(ctx.root).join(".")}`);
  }
};
