import fs from "node:fs/promises";
import path from "node:path";
import { findSymlink, resolveInsideRoot } from "../../utils/safePath";
import { commandText } from "../toolchain";
import type { Toolchain } from "../toolchain/types";
import { SetupFailedError, commitDependencies, gitDiff, reclaimPaths, restoreClone, setupWorkspace, workspacePath } from "../workspaceService";
import { ComparisonResult, KeptVersion, describeComparisonsForApprover, describeOldVersion, keepOldVersion } from "./comparison";
import { DependencyChange, RepositoryPolicy, describeDependencyChange, installCommand, opensToPlan, replacesDependency, withDependencyChanges } from "./repoPolicy";

type SetupResult = Awaited<ReturnType<typeof setupWorkspace>>;

/** What installing the approved dependency lines did, for the agent, the reviewer and the approver (limitation 52). */
export interface InstalledDependencies {
  lines: DependencyChange[];
  command: string;
  /** Every dependency file that is not as it was at the run's commit. */
  files: Array<{ file: string; added: number; removed: number }>;
  /** Approved files the install itself changed further. */
  rewritten: string[];
  /** Files the install changed or made that nobody named as dependency files: not in the change. */
  leftOut: string[];
  /** Checks that passed on the untouched code and fail with the new versions. */
  broken: string[];
  /** The project from before the lines, when one of them changed or removed a dependency and it could be kept. */
  old?: KeptVersion;
}

/** What the planner may do to the project's dependencies, as its prompt says it. */
export const dependenciesForPlanner = (policy: RepositoryPolicy | null | undefined, toolchain: Toolchain) => {
  const files = (toolchain.dependencyFiles ?? []).filter((file) => opensToPlan(file, policy, toolchain));
  const command = installCommand(toolchain);
  const why = !toolchain.dependencyFiles
    ? "nobody has said yet which files list them"
    : !files.length
      ? "the repository's settings name no file a plan may change"
      : !command
        ? "the repository has no command to install them with"
        : "";
  return why || !command
    ? `A plan cannot change this project's dependencies: ${why}. Leave dependencyChanges empty, and if the ticket needs one changed, say so under questions.`
    : `They are listed in: ${files.join(", ")}. Approved lines are installed with: ${commandText(command)}`;
};

/**
 * Writes the approved lines on a clean copy of the run's commit and installs them, before the agent has
 * written anything: the only step with network that a plan can change, so nothing the agent wrote runs with it.
 * The checks run again, and what the new versions broke is the agent's work, never "failing before".
 */
export const installDependencies = async (
  executionId: string,
  input: {
    /** The run's commit, which the clone is on. */
    baseSha: string;
    lines: DependencyChange[];
    /** With the image setup starts from, not the snapshot it left. */
    toolchain: Toolchain;
    policy: RepositoryPolicy | null;
    checks: Array<{ name: string; command: string[] }>;
    options: NonNullable<Parameters<typeof setupWorkspace>[3]>;
    before: SetupResult;
  },
): Promise<{ installed: InstalledDependencies; setup: SetupResult } | { failed: string }> => {
  const { lines, toolchain, policy, before } = input;
  const failed = (why: string) => ({ failed: `The approved dependency lines were not installed: ${why}` });
  const command = installCommand(toolchain);
  if (!command) return failed("the repository has no setup command and no toolchain.updateDependencies. Set one, then retry.");
  const mayChange = (file: string) => opensToPlan(file, policy, toolchain);

  const old = lines.some(replacesDependency) ? await keepOldVersion(executionId, before) : undefined;
  await restoreClone(executionId);
  const root = workspacePath(executionId);
  const read = (file: string) => fs.readFile(path.join(root, file), "utf8").catch(() => undefined);
  const written = new Map<string, string>();
  // Checked again here, not trusted from the plan step: a plan can also come from the API.
  for (const file of new Set(lines.map((line) => line.file))) {
    const usable = resolveInsideRoot(root, file)?.relativePath === file && !findSymlink(root, file) && mayChange(file);
    const content = usable ? await read(file) : undefined;
    const next = content === undefined ? undefined : withDependencyChanges(content, lines.filter((line) => line.file === file));
    if (next === undefined) return failed(`${file} is not a dependency file a plan may change, or a line in it is not the one the plan names. Retry to plan again.`);
    written.set(file, next);
  }
  await reclaimPaths(executionId, [...written.keys()]);
  for (const [file, content] of written) await fs.writeFile(path.join(root, file), content, "utf8");

  let setup: SetupResult;
  try {
    setup = await setupWorkspace(executionId, toolchain, input.checks, { ...input.options, install: command });
  } catch (error) {
    if (!(error instanceof SetupFailedError)) throw error;
    const hint = toolchain.updateDependencies ? "" : " It is the setup command; if that one refuses a lockfile that is out of date, set toolchain.updateDependencies to one that refreshes it.";
    return failed(`"${commandText(command)}" failed.${hint} The end of its output:\n${error.message.slice(-4000)}`);
  }
  const committed = await commitDependencies(executionId, mayChange, before.setupOutputs, setup.setupOutputs);
  if (!committed) return failed(`"${commandText(command)}" put the approved lines back as they were.`);

  // A private registry's token can end up in a lockfile's addresses; the agent's own diff is checked later, this one only here.
  const secrets = Object.values({ ...input.options.secrets, ...input.options.testSecrets }).filter((secret) => secret.length >= 8);
  const diff = await gitDiff(executionId, input.baseSha);
  if (secrets.some((secret) => diff.includes(secret))) return failed(`"${commandText(command)}" wrote one of the repository's secrets into a dependency file.`);

  const rewritten: string[] = [];
  for (const [file, content] of written) if ((await read(file)) !== content) rewritten.push(file);
  const passedBefore = new Set(before.baseline.filter((result) => result.passed).map((result) => result.check));
  return {
    installed: {
      lines,
      command: commandText(command),
      files: committed.files,
      rewritten,
      leftOut: committed.leftOut,
      broken: setup.baseline.filter((result) => !result.passed && passedBefore.has(result.check)).map((result) => result.check),
      ...(old ? { old } : {}),
    },
    setup,
  };
};

const counts = (files: InstalledDependencies["files"]) => files.map(({ file, added, removed }) => `${file} (+${added} −${removed})`).join(", ");

/** What the agent is told, with its environment. */
export const describeForAgent = ({ command, files, broken, old }: InstalledDependencies) =>
  [
    `Dependencies: the lines the approved plan lists under dependencyChanges are already written and installed (${command}). They are not part of your diff, and these files stay locked: ${files.map(({ file }) => file).join(", ")}.`,
    broken.length
      ? `With the new versions these checks fail that passed before: ${broken.join(", ")}. Making them pass, in the code that uses the packages, is part of this ticket.`
      : "Every check that passed before still passes with them. If nothing else is left of the ticket, call finish with status done without changing a file.",
    "If the ticket cannot be done with these packages and versions, call finish with status blocked and name the one it needs.",
    ...(old ? [describeOldVersion()] : []),
  ].join(" ");

/** What the reviewer is told, with what verification ran: these lines are not in the diff it reads. */
export const describeForReviewer = ({ lines, command, files }: InstalledDependencies) =>
  [
    "Dependencies: the person approved these lines with the plan. They were written and installed before the agent started, so they are part of the change but not of the diff below. Do not ask for them:",
    ...lines.map((line) => `- ${describeDependencyChange(line)}`),
    `Installed with ${command}; dependency files changed: ${counts(files)}. The checks above ran with the new versions.`,
    'When these lines are all the ticket needs, the diff is empty or changes only tests: check that the code needs no change, then answer sourceChanged "not needed" and judge the rest on the code as it is.',
  ].join("\n");

const MAX_NAMED_FILES = 10;
const named = (files: string[]) => `${files.slice(0, MAX_NAMED_FILES).join(", ")}${files.length > MAX_NAMED_FILES ? ` and ${files.length - MAX_NAMED_FILES} more` : ""}`;

/** What the approver should look at, each a sentence of its own. */
export const describeDependenciesForApprover = ({ lines, command, files, rewritten, leftOut }: InstalledDependencies, compared: ComparisonResult[] = [], notNeeded?: string) => {
  const comparisons = describeComparisonsForApprover(compared);
  const generated = files.filter(({ file }) => !lines.some((line) => line.file === file));
  return [
    ...lines.map((line) => `Dependency line approved with the plan: ${describeDependencyChange(line)}`),
    ...(generated.length ? [`Installing it (${command}) also changed ${counts(generated)}`] : []),
    ...(rewritten.length ? [`The install changed more in ${rewritten.join(", ")} than the approved lines: look at ${rewritten.length > 1 ? "them" : "it"} in the diff`] : []),
    ...(leftOut.length ? [`The install also changed files that the settings do not name as dependency files, so they are not in this change: ${named(leftOut)}`] : []),
    // Three attempts said no file is read differently, and none had run the old library (dynamic-csv, a3799563; row 135).
    ...(comparisons.length
      ? comparisons
      : lines.some(replacesDependency)
        ? [`A dependency was changed or removed, and Tickwright did not compare results with the old version: treat any statement that they stayed the same as unchecked${notNeeded ? `. The agent's reason: ${notNeeded}` : ""}`]
        : []),
  ];
};
