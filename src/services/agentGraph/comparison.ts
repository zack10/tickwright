import fs from "node:fs/promises";
import path from "node:path";
import { describeError } from "../../utils/safeError";
import { Comparison, OldVersion } from "../sandbox/tools";
import { Toolchain } from "../toolchain";
import {
  ProgressReporter,
  copyFiles,
  copyWorkspace,
  execInSandbox,
  keepOutputOutOfDiffs,
  oldVersionId,
  prepareVerification,
  removeStaleCopies,
  resetWorkspace,
  startSandbox,
  stopSandbox,
  verifyWorkspace,
  workspacePath,
} from "../workspaceService";
import { RepositoryPolicy } from "./repoPolicy";

/** The project as it was before approved lines changed a dependency, kept under an id of its own (limitation 135). */
export interface KeptVersion {
  image: string;
  setupOutputs: string[];
}

/** What a run compared, or why it did not, from the attempt whose change is judged. */
export interface Comparisons {
  made: Comparison[];
  notNeeded?: string;
}

/** One comparison as verification repeated it on the final change; `gone` names files it needs that the change no longer has. */
export interface ComparisonResult extends Comparison {
  gone?: string[];
  same?: boolean;
  old?: { passed: boolean; output: string };
  now?: { passed: boolean; output: string };
}

const MAX_OUTPUT = 2000;
const MAX_CHANGED_LINES = 5;
/** The start and the end: a command's result can be at either. */
const short = (text: string, max: number) => {
  const all = text.trim();
  return all.length <= max ? all : `${all.slice(0, max / 2)} […] ${all.slice(-max / 2)}`;
};
const oneLine = (text: string, max: number) => short(text.replace(/\s+/g, " "), max);

/** Keeps the project and its environment before the install replaces them. A run without them goes on, with the note that nothing was compared. */
export const keepOldVersion = async (executionId: string, setup: KeptVersion): Promise<KeptVersion | undefined> => {
  try {
    return { image: await copyWorkspace(executionId, setup.image), setupOutputs: setup.setupOutputs };
  } catch (error) {
    console.error(`The old version was not kept for ${executionId}: ${describeError(error)}`);
    return undefined;
  }
};

/** Puts the old side back as it was, then the comparison's own files: nothing an earlier command left there counts. */
const prepareOldVersion = async (executionId: string, old: KeptVersion, files: string[]) => {
  const id = oldVersionId(executionId);
  await resetWorkspace(id);
  await prepareVerification(id, old.image, old.setupOutputs);
  if (files.length) await copyFiles(executionId, id, files);
};

/** Both sides for the agent's tool; the old one's container starts when it is first used. */
export const oldVersionFor = (
  executionId: string,
  toolchain: Toolchain,
  old: KeptVersion,
  policy: RepositoryPolicy | null,
  secrets: Record<string, string>,
  before: Comparisons | null,
): { side: OldVersion; stop: () => Promise<void> } => {
  const id = oldVersionId(executionId);
  const masked = Object.values(secrets);
  let started = false;
  return {
    side: {
      made: before?.made ?? [],
      notNeeded: before?.notNeeded,
      run: async (command, files, timeoutMs) => {
        await prepareOldVersion(executionId, old, files);
        if (!started) await startSandbox(id, { ...toolchain, image: old.image }, policy, secrets);
        started = true;
        const shell = ["sh", "-c", command];
        const before = await execInSandbox(id, shell, timeoutMs, masked);
        // What a comparison writes is not the agent's change.
        const now = await keepOutputOutOfDiffs(executionId, async () => {
          await removeStaleCopies(executionId);
          return execInSandbox(executionId, shell, timeoutMs, masked);
        });
        return { old: before, now };
      },
    },
    stop: () => stopSandbox(id),
  };
};

/**
 * Runs the attempt's comparisons again, in new containers, on the final change: what they gave while the agent
 * worked may be from before its last edit. Evidence only: a difference may be what the ticket wants.
 */
export const repeatComparisons = async (
  executionId: string,
  toolchain: Toolchain,
  old: KeptVersion,
  comparisons: Comparisons | null,
  setupOutputs: string[],
  policy: RepositoryPolicy | null,
  secrets: Record<string, string>,
  report: ProgressReporter,
): Promise<ComparisonResult[]> => {
  const results: ComparisonResult[] = [];
  for (const { command, files } of comparisons?.made ?? [])
    try {
      const gone: string[] = [];
      for (const file of files)
        if (!(await fs.lstat(path.join(workspacePath(executionId), file)).then((stat) => stat.isFile(), () => false))) gone.push(file);
      if (gone.length) {
        results.push({ command, files, gone });
        continue;
      }
      const checks = { run: [{ name: "comparison", command: ["sh", "-c", command], optional: true }], unavailable: [] };
      const run = async (id: string, image: string) => {
        const { results: [result] } = await verifyWorkspace(id, { ...toolchain, image }, checks, [], report, policy, secrets);
        return { passed: result.passed, output: result.output.trim() };
      };
      await prepareOldVersion(executionId, old, files);
      const before = await run(oldVersionId(executionId), old.image);
      await prepareVerification(executionId, toolchain.image, setupOutputs);
      const now = await run(executionId, toolchain.image);
      results.push({
        command,
        files,
        same: before.passed === now.passed && before.output === now.output,
        old: { ...before, output: short(before.output, MAX_OUTPUT) },
        now: { ...now, output: short(now.output, MAX_OUTPUT) },
      });
    } catch (error) {
      console.error(`A comparison was not repeated for ${executionId}: ${describeError(error)}`);
    }
  return results;
};

const outcome = ({ passed, output }: { passed: boolean; output: string }) => `${passed ? "" : "failed: "}${output || "(no output)"}`;

/** For the agent, with its environment. Only in a run that has the old version, so no other ticket reads it. */
export const describeOldVersion = () =>
  [
    "The code before this ticket is kept with the old package installed: compare_versions runs one command on it and on your change, and shows both results.",
    "Use it before you finish. Choose inputs on which the two versions could give different results, not only the ticket's examples.",
    "Keep what must stay the same, and name in your summary every difference that remains. The reviewer and the person approving see what your last comparisons give on the final change.",
  ].join(" ");

/** For the reviewer: facts in place of the agent's statement. */
export const describeComparisonsForReviewer = (results: ComparisonResult[], notNeeded?: string) => {
  const repeated = results.filter((result) => result.old);
  if (!repeated.length)
    return `Comparison with the old version: none was made on this change${notNeeded ? `; the agent's reason: ${notNeeded}` : ""}. A statement that results stayed the same is unchecked. That alone is no reason to reject.`;
  return [
    "Comparison with the old version, run by verification on the code before this ticket with the old package, and on this change. A difference is only a problem when the ticket does not want it. Where the ticket says results stay the same, a result the old version gave and that is now another one is an issue, never only a suggestion, also for an input the ticket does not name.",
    // A correct upgrade was rejected for `1w` when the ticket asked for `2 weeks` (a15ee678, 2026-12-25).
    "One kind of difference is not a problem. When the ticket asks for something the new version can do, other inputs that the old version refused or gave no result for, and that now work for that same reason, come with what it asks for, also where it says that every other result stays the same: that is no reason to answer no or to list an issue. Name them in suggestions, for the person approving the change:",
    ...repeated.map(({ command, same, old, now }) =>
      same ? `- ${command}\n  both gave: ${outcome(now!)}` : `- ${command}\n  old version gave: ${outcome(old!)}\n  this change gives: ${outcome(now!)}`,
    ),
  ].join("\n");
};

/** The lines that differ, side by side; the whole outputs when their lines cannot be paired. */
const describeDifference = (old: NonNullable<ComparisonResult["old"]>, now: NonNullable<ComparisonResult["now"]>) => {
  const [before, after] = [old.output.split("\n"), now.output.split("\n")];
  if (old.passed !== now.passed || before.length !== after.length) return `old: ${oneLine(outcome(old), 300)} → new: ${oneLine(outcome(now), 300)}`;
  const changed = before.flatMap((line, index) => (line === after[index] ? [] : [`old: ${oneLine(line, 150)} → new: ${oneLine(after[index], 150)}`]));
  const more = changed.length - MAX_CHANGED_LINES;
  return `${changed.length} of ${before.length} lines differ: ${changed.slice(0, MAX_CHANGED_LINES).join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
};

/** For the person approving, each a sentence of its own; none when nothing was compared. */
export const describeComparisonsForApprover = (results: ComparisonResult[]) =>
  results
    .filter((result) => result.old)
    .map(({ command, same, old, now }) =>
      same
        ? `Compared with the old version, same result: ${oneLine(command, 300)}`
        : `Compared with the old version, different result: ${oneLine(command, 300)} → ${describeDifference(old!, now!)}`,
    );
