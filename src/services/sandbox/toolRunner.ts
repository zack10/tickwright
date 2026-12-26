import prisma, { json } from "../../db";
import { RepositoryPolicy, lockedPaths, opensToPlan, testChangesOf } from "../agentGraph/repoPolicy";
import { ToolCall, ToolDefinition } from "../llm/types";
import { Toolchain, isTestFile, selectChecks } from "../toolchain";
import { testSecretsOf } from "../setupSecrets";
import { baseFileContent, changedFiles, changedLines, execInSandbox, keepOutputOutOfDiffs, reclaimPaths, removeStaleCopies, trackedFiles, withPartialChange, workspacePath } from "../workspaceService";
import { CHECK_TIMEOUT_MS, ToolContext, ToolOutcome, ToolStatus, executeTool } from "./tools";

// Stored output is capped; the full output already went to the model.
const MAX_STORED_OUTPUT_CHARS = 10_000;

/** Where tool calls are recorded; the Prisma version writes the ToolCall table. */
export interface ToolCallRecorder {
  create(data: { name: string; input: unknown; policy: unknown }): Promise<string>;
  update(
    id: string,
    data: {
      status: "RUNNING" | ToolStatus;
      output?: unknown;
      policy?: unknown;
      startedAt?: Date;
      completedAt?: Date;
    },
  ): Promise<void>;
}

export { json };

export const prismaToolCallRecorder = (attemptId: string): ToolCallRecorder => ({
  async create({ name, input, policy }) {
    const row = await prisma.toolCall.create({
      data: { attemptId, name, input: json(input), policy: json(policy) },
    });
    return row.id;
  },
  async update(id, { output, policy, ...rest }) {
    await prisma.toolCall.update({
      where: { id },
      data: {
        ...rest,
        ...(output === undefined ? {} : { output: json(output) }),
        ...(policy === undefined ? {} : { policy: json(policy) }),
      },
    });
  },
});

/**
 * Runs one tool call and records it: REQUESTED with the policy in force,
 * RUNNING, then COMPLETED, DENIED or FAILED with its (capped) output.
 */
export const runRecordedTool = async (
  ctx: ToolContext,
  call: ToolCall,
  recorder: ToolCallRecorder,
  tools?: ToolDefinition[],
): Promise<ToolOutcome> => {
  const policy = { protectedPaths: ctx.protectedPaths, checkScripts: ctx.checkScripts };
  const id = await recorder.create({ name: call.name, input: call.arguments, policy });
  await recorder.update(id, { status: "RUNNING", startedAt: new Date() });
  const outcome = await executeTool(ctx, call.name, call.arguments, tools);
  await recorder.update(id, {
    status: outcome.status,
    output: {
      text: outcome.output.slice(0, MAX_STORED_OUTPUT_CHARS),
      truncated: outcome.output.length > MAX_STORED_OUTPUT_CHARS,
      ...(outcome.finish ? { finish: outcome.finish } : {}),
      ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
    },
    // Denials record why, so a run can be audited without the transcript.
    ...(outcome.status === "DENIED" ? { policy: { ...policy, denied: outcome.output } } : {}),
    completedAt: new Date(),
  });
  return outcome;
};

/**
 * The commit whose test files are locked. A follow-up round starts at the PR's
 * head, but tests the PR itself added are the agent's own work under review and
 * may change; tests from before the PR may not (dynamic-csv PR #15, round 1).
 */
export const lockedTestsCommit = async (executionId: string) =>
  (await prisma.execution.findUnique({ where: { id: executionId }, select: { parentExecution: { select: { baseSha: true } } } }))
    ?.parentExecution?.baseSha ?? "HEAD";

/**
 * The existing test lines this run may change: read from the plan a person approved,
 * never from anything the agent says during the run (limitation 31).
 */
export const approvedTestChanges = async (executionId: string) => {
  const plan = await prisma.plan.findFirst({ where: { executionId, status: "APPROVED" }, orderBy: { version: "desc" }, include: { tasks: true } });
  return testChangesOf((plan?.tasks[0]?.expectedOutput as { testsToChange?: unknown } | null)?.testsToChange);
};

/** The tool context for an execution, from its repository's settings and toolchain. */
export const executionToolContext = async (
  executionId: string,
  repository: { id: string; executionPolicy: unknown; verificationConfig: unknown },
  toolchain: Toolchain,
  failingBefore: Record<string, string> = {},
): Promise<ToolContext> => {
  const policy = repository.executionPolicy as RepositoryPolicy | null;
  const checks = selectChecks(toolchain, repository.verificationConfig).run;
  // The sandbox has them as env; only masking needs the values here.
  const secrets = Object.values(await testSecretsOf(repository.id));
  const baseFiles = new Set(await trackedFiles(executionId));
  const lockedAt = await lockedTestsCommit(executionId);
  const lockedFiles = lockedAt === "HEAD" ? baseFiles : new Set(await trackedFiles(executionId, lockedAt));
  // An attempt that continues from kept changes already passed the gate, whichever test file it used: counting only
  // new files would close the code to a retry whose test is in the project's own test file.
  const newTest = (await changedFiles(executionId)).some((file) => isTestFile(toolchain, file));
  return {
    root: workspacePath(executionId),
    protectedPaths: lockedPaths(policy, toolchain),
    dependencyFile: (file) => opensToPlan(file, policy, toolchain),
    checkScripts: checks.map((check) => check.name),
    runCheck: (name) => {
      const check = checks.find((candidate) => candidate.name === name);
      if (!check) throw new Error(`Unknown check "${name}"`);
      // What the check writes (build output, caches) is not the agent's change.
      return keepOutputOutOfDiffs(executionId, async () => {
        await removeStaleCopies(executionId);
        return execInSandbox(executionId, check.command, (policy?.checkTimeoutSeconds ?? CHECK_TIMEOUT_MS / 1000) * 1000, secrets);
      });
    },
    // What the agent's commands write is its change: visible in the diff and policed there.
    // Stale copies go first, as in verification, so the agent sees what verification will (row 109, fd068101).
    runCommand: async (command, timeoutMs) => {
      await removeStaleCopies(executionId);
      return execInSandbox(executionId, ["sh", "-c", command], timeoutMs, secrets);
    },
    reclaimPaths: (paths) => reclaimPaths(executionId, paths),
    asItIsNow: (work) => withPartialChange(executionId, () => true, work),
    isTestFile: (file) => isTestFile(toolchain, file),
    isBaseFile: (file) => lockedFiles.has(file),
    baseContent: (file) => baseFileContent(executionId, file, lockedAt),
    approvedTestLines: await approvedTestChanges(executionId),
    changedLines: (file) => changedLines(executionId, file),
    reproduction: { shown: newTest, newTest },
    limits: {
      maxOutputChars: policy?.maxToolOutputChars,
      maxReadLines: policy?.maxReadLines,
      checkTimeoutSeconds: policy?.checkTimeoutSeconds,
      maxFileBytes: policy?.maxFileBytes,
    },
    failingBefore,
    changedFiles: () => changedFiles(executionId),
    changedTestFiles: async () => (await changedFiles(executionId)).filter((file) => isTestFile(toolchain, file)),
  };
};
