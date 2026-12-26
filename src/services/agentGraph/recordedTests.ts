import fs from "node:fs/promises";
import path from "node:path";
import { RecordedTests, agentTestCheck, namesFile } from "../sandbox/tools";
import { Toolchain } from "../toolchain";
import { ProgressReporter, RecordedProof, prepareVerification, reclaimPaths, verifyWorkspace, withPartialChange, workspacePath } from "../workspaceService";
import { describeFailedCheck } from "./failedCheck";
import { RepositoryPolicy, onlyAddsLines } from "./repoPolicy";

type Results = Awaited<ReturnType<typeof verifyWorkspace>>["results"];

/** A recorded command as a check; the name is how its result is found again. */
export const recordedChecks = (recorded: RecordedTests | null) => (recorded?.commands ?? []).map((command) => agentTestCheck({ command })!);

/**
 * Recorded files that no longer hold every line they had: a formatter re-spaced them, or a shell command
 * loosened them. Text cannot tell which (gofmt on go/06, 3 of 10 correct runs sent back), so the recorded copy is run instead.
 */
export const alteredRecords = (recorded: RecordedTests, now: Record<string, string | undefined>) =>
  Object.entries(recorded.files)
    .filter(([file, content]) => now[file] !== undefined && !onlyAddsLines(content, now[file] as string))
    .map(([file]) => file);

/** The message for the next attempt, or for the person on the last one. */
export const describeBrokenRecord = (script: string, output: string) =>
  [
    "A test you wrote before the change passes on the old code and fails with your change. Read the failure below to see which of these it is:",
    "- A different result: your change altered something that must stay as it was. Fix the change.",
    "- The test calls a name or file that your change renamed or moved: test through the code that uses it and is still there, or call skip_reproduction with that reason.",
    "- The command lists source files and the code moved to another one: run the test with run_check, or with a command that covers the whole package.",
    "- The test records a result the ticket asks to change: leave that case out.",
    describeFailedCheck(script, output),
  ].join("\n");

/**
 * Runs the tests of today's behaviour on the old code, exactly as they were when they were recorded,
 * after verification ran them with the change (limitation 19). `broken` is a result the change
 * altered, `removed` that the agent took its own tests out; a proof that is not `proven` says nothing about the change, only that the tests show nothing.
 * Every recorded file needs one run that passes on both codes; a command that fails on the old code cancels no
 * other run (d3ed414e: `sed <notes in /tmp>; tail <test file>` outweighed the project's own check).
 */
export const proveRecordedTests = async (
  executionId: string,
  toolchain: Toolchain,
  recorded: RecordedTests | null,
  withChange: Results,
  checks: Array<{ name: string; command: string[] }>,
  setupOutputs: string[],
  policy: RepositoryPolicy | null,
  secrets: Record<string, string>,
  report: ProgressReporter,
): Promise<{ proof?: RecordedProof; broken?: string; removed?: boolean }> => {
  if (!recorded) return {};
  const files = Object.keys(recorded.files);
  const root = workspacePath(executionId);
  const now: Record<string, string | undefined> = {};
  for (const file of files) now[file] = await fs.readFile(path.join(root, file), "utf8").catch(() => undefined);
  let altered: string[] = [];
  const proof = (why?: string): { proof: RecordedProof } => ({ proof: { files, commands: [...recorded.commands, ...recorded.checks], proven: !why, ...(why ? { why } : {}), ...(altered.length ? { altered } : {}) } });
  // Not put back beside the change: a renamed copy may define the same tests twice, which stops some projects from building.
  const gone = files.filter((file) => now[file] === undefined);
  if (gone.length) return { ...proof(`${gone.join(", ")} is no longer in the change`), removed: true };
  altered = alteredRecords(recorded, now);

  const putBack = async (changed: string[], contents: Record<string, string>) => {
    await reclaimPaths(executionId, changed.filter((file) => now[file] !== undefined));
    for (const file of changed) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), contents[file], "utf8");
    }
  };
  const runAll = async (run: Array<{ name: string; command: string[] }>) =>
    (await verifyWorkspace(executionId, toolchain, { run, unavailable: [] }, [], report, policy, secrets, true)).results;
  const commands = recordedChecks(recorded);
  const all = [...commands, ...checks.filter((check) => recorded.checks.includes(check.name))];
  // Verification ran the files as the change has them. Where those differ, the recorded copy decides, in the whole change;
  // else a failed one is run again first, as any failing check is: a random failure is not a changed result.
  const failing = commands.filter((check) => withChange.some((result) => result.script === check.name && !result.passed));
  const onChange = altered.length
    ? await withPartialChange(executionId, () => true, async () => {
        await putBack(altered, recorded.files);
        await prepareVerification(executionId, toolchain.image, setupOutputs);
        return runAll(all);
      })
    : failing.length
      ? await runAll(failing)
      : [];
  const stillFailing = onChange.filter((result) => !result.passed);
  const asRecorded = { ...recorded.beside, ...recorded.files };
  for (const file of Object.keys(recorded.beside)) now[file] = await fs.readFile(path.join(root, file), "utf8").catch(() => undefined);
  const onOldCode = await withPartialChange(executionId, (file) => asRecorded[file] !== undefined, async () => {
    // As recorded: a line added since may call code that only the change has, which stops a compiled test file from building.
    await putBack(Object.keys(asRecorded).filter((file) => now[file] !== asRecorded[file]), asRecorded);
    // Build output from the changed code must not stand in for the old sources.
    await prepareVerification(executionId, toolchain.image, setupOutputs);
    return runAll(all);
  });
  const passedBefore = (script: string) => onOldCode.some((result) => result.script === script && result.passed);
  const broken = stillFailing.find((result) => passedBefore(result.script));
  if (broken) return { ...proof("the change alters a result they check"), broken: describeBrokenRecord(broken.script, broken.output) };
  const ignored = onOldCode.filter((result) => !result.passed).map((result) => result.script);
  const shows = (file: string) =>
    recorded.checks.some(passedBefore) || recorded.commands.some((command, index) => namesFile(file, command) && passedBefore(commands[index].name));
  const unshown = files.filter((file) => !shows(file));
  if (unshown.length) {
    const { proof: missing } = proof(`on the code before the change, in a new container, this fails: ${ignored.join(", ")}`);
    return { proof: { ...missing, files: unshown } };
  }
  return ignored.length ? { proof: { ...proof().proof, ignored } } : proof();
};
