import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { Prisma, Repository } from "@prisma/client";
import fs from "node:fs/promises";
import path from "node:path";
import { ExecutionAgentMode, config } from "../../config";
import prisma from "../../db";
import { sourceControlFor } from "../../integrations/sourceControl";
import { writeActionsToRoot } from "../../utils/codeWriter";
import {
  EXECUTION_PROMPTS,
  ExecutionPromptName,
  RenderedPrompt,
  executionPromptFragment,
  renderExecutionPrompt,
} from "../../prompts";
import { NonRetryableError, describeError } from "../../utils/safeError";
import { parseAgentOutput } from "../../utils/llmUtils";
import { ExecutionCanceledError, hashSnapshot, isCanceled, ticketOf } from "../executionService";
import { DurableCheckpointSaver, prismaCheckpointStore } from "./checkpointer";
import {
  askAgent,
  askAgentWithTools,
  executionTokensUsed,
  graphEvent,
  parseJsonRecord,
  resolveAgentCalls,
} from "./agentCalls";
import type { CallModel, ReasoningEffortConfig } from "./agentCalls";
import { agentForRun } from "../../utils/agentConfig";
import { ANSWER_FINDING_TOOL, COMPARE_VERSIONS_TOOL, Cases, RecordedTests, RequestedTest, ReviewVerdict, SANDBOX_TOOLS, agentTestCheck, describeBehaviour, describeCases, describeLocation, describeReproduction, otherTestCommands, touchesFinding } from "../sandbox/tools";
import { REVIEW_LEAST_TOKENS, reviewOutcome, runReviewer } from "./reviewer";
import { describeFailedCheck, keepFailedCheck } from "./failedCheck";
import { proveRecordedTests, recordedChecks } from "./recordedTests";
import {
  executionToolContext,
  lockedTestsCommit,
  approvedTestChanges,
  prismaToolCallRecorder,
  runRecordedTool,
} from "../sandbox/toolRunner";
import {
  baseFileContent,
  committedChangesSince,
  changedFiles,
  changedLines,
  changes,
  linesNotInBase,
  runDocker,
  cloneWorkspace,
  gitDiff,
  describeRecordedTests,
  ProgressReporter,
  SetupFailedError,
  checkoutCommit,
  firstParents,
  prepareVerification,
  setupWorkspace,
  buildEnvironmentImage,
  removeWorkspace,
  ChangeNotRestoredError,
  putChangeBack,
  saveChange,
  SavedChange,
  resetWorkspace,
  restoreSetAside,
  restoreClone,
  trackedFiles,
  startSandbox,
  gitIsMissing,
  stopSandbox,
  verifyWorkspace,
  reclaimPaths,
  withPartialChange,
  withoutAddedHunks,
  workspacePath,
  zeroContextDiff,
} from "../workspaceService";
import {
  commandText,
  Toolchain,
  ToolchainResolution,
  describeEnvironment,
  describeToolchain,
  isTestFile,
  fsRepoFiles,
  resolveToolchain,
  testCoverage,
  selectChecks,
} from "../toolchain";
import {
  FixedEnvironment,
  StoredProposal,
  applyProposal,
  describeNoEnvironment,
  discoverEnvironment,
  discoveryFiles,
  hashProposal,
} from "../toolchain/discovery";
import { AgentStep, AgentStopReason, attemptAllowance, describeAttempt, readingAllowance, runAgentLoop } from "./agentLoop";
import { addedLegalLines, describeForApprover, reviewDiffSafety } from "./diffReview";
import { secretValuesOfExecution, setupSecretsOf, testSecretsOf } from "../setupSecrets";
import { ensureDiskSpace } from "../environmentSweep";
import { fileActionsError } from "./outputFormat";
import { RepoContext, collectRepoContext, instructionsOf } from "./repoContext";
import { describeApprovedPlan, storedPlan, untestedFiles } from "./planning";
import { ComparisonResult, Comparisons, describeComparisonsForReviewer, oldVersionFor, repeatComparisons } from "./comparison";
import { InstalledDependencies, describeDependenciesForApprover, describeForAgent, describeForReviewer, installDependencies } from "./dependencies";
import { answerUnchangedRound, describeKeptAnswers, followUpTicket, onlyAnswers, replyToFindings, roundFeedback, roundFindings, saveFindingAnswers } from "../followUps";
import { DEFAULT_SETUP_ANCESTORS, RepositoryPolicy, TestLineChange, checkExistingTests, checkPlannedFiles, checkRepositoryPolicy, dependencyFilesUnknown, describeDependencyChange, lockedPaths, onlyAddsLines, withoutApprovedLines } from "./repoPolicy";
import { taskTypeRules } from "../taskTypes";

const MAX_ATTEMPTS = 3;
const DEFAULT_ATTEMPT_SHARE = 0.5;
const FILE_BLOCK_FORMAT = executionPromptFragment("fileFormat");

type VerificationResult = Awaited<ReturnType<typeof verifyWorkspace>>;
type GraphRoute =
  | "retry"
  | "blocked"
  | "review"
  | "implemented"
  | "verify"
  | "artifact"
  | "skipped"
  | "proceed"
  | "answered"
  | undefined;

interface CheckedChange {
  change: SavedChange;
  attemptId: string;
  attemptNumber: number;
  verification: VerificationResult | undefined;
  comparisons: Comparisons | null;
  reviewObjections: string[];
  reviewSuggestions: string[];
}

const ExecutionGraphState = Annotation.Root({
  executionId: Annotation<string>(),
  baseSha: Annotation<string | undefined>(),
  planTaskId: Annotation<string | undefined>(),
  agentProvider: Annotation<string | undefined>(),
  agentModel: Annotation<string | undefined>(),
  agentApiKey: Annotation<string | undefined>(),
  /** A model per kind of call (agent config.models, keyed by prompt name); the agent's own where unset. */
  callModels: Annotation<Partial<Record<ExecutionPromptName, CallModel>>>({ reducer: (_old, value) => value, default: () => ({}) }),
  /** Reasoning effort per kind of call (agent config.reasoningEffort, keyed by prompt name). */
  reasoningEffort: Annotation<ReasoningEffortConfig>({ reducer: (_old, value) => value, default: () => ({}) }),
  ticket: Annotation<string | undefined>(),
  repoContext: Annotation<RepoContext | undefined>(),
  // How the repository is installed and checked, resolved after cloning.
  toolchain: Annotation<Toolchain | undefined>(),
  // What setup installed inside the workspace, restored before verification.
  setupOutputs: Annotation<string[]>({ reducer: (_old, value) => value, default: () => [] }),
  // Checks that failed on the unmodified code (the baseline), with the end of their output.
  failingBefore: Annotation<Record<string, string>>({ reducer: (_old, value) => value, default: () => ({}) }),
  // The dependency lines the approved plan had installed; they are committed in the clone, so diffs start after them.
  dependencies: Annotation<InstalledDependencies | undefined>(),
  // Set when the run uses an environment the agent proposed and nobody approved yet.
  environmentProposal: Annotation<ProposedEnvironment | undefined>(),
  // The environment as the prompts describe it (image, checks and their commands).
  environment: Annotation<string | undefined>(),
  internalPlan: Annotation<string>({
    reducer: (_current, update) => update,
    default: () => "",
  }),
  attemptNumber: Annotation<number>({
    reducer: (_current, update) => update,
    default: () => 0,
  }),
  attemptId: Annotation<string | undefined>(),
  lastFailure: Annotation<string>({
    reducer: (_current, update) => update,
    default: () => "",
  }),
  // The tests the last review said are missing; the next attempt's finish waits for them.
  requestedTests: Annotation<RequestedTest[]>({ reducer: (_old, value) => value, default: () => [] }),
  // The kind of task: the label's, else the approved plan's; unset is "change", the rules every run had before types.
  taskType: Annotation<string | undefined>(),
  // The ticket's stated requirements from the approved plan; the reviewer's verdict answers each.
  requirements: Annotation<string[]>({ reducer: (_old, value) => value, default: () => [] }),
  verification: Annotation<VerificationResult | undefined>(),
  route: Annotation<GraphRoute>(),
  agentMode: Annotation<ExecutionAgentMode>({
    reducer: (_current, update) => update,
    default: () => "single_shot",
  }),
  // Execution budget, set in load_context; enforced by the agent loop.
  maxSteps: Annotation<number>({
    reducer: (_current, update) => update,
    default: () => config.agentMaxSteps,
  }),
  maxTokens: Annotation<number>({
    reducer: (_current, update) => update,
    default: () => 0,
  }),
  deadline: Annotation<number>({
    reducer: (_current, update) => update,
    default: () => 0,
  }),
  // Share of the remaining tokens and time each attempt but the last may use.
  attemptShare: Annotation<number>({
    reducer: (_current, update) => update,
    default: () => DEFAULT_ATTEMPT_SHARE,
  }),
  // What the last tool-loop attempt did, for the failure analysis.
  attemptLog: Annotation<string>({
    reducer: (_current, update) => update,
    default: () => "",
  }),
  // Whether the next attempt continues from the last attempt's changes
  // instead of the base commit.
  keepChanges: Annotation<boolean>({
    reducer: (_current, update) => update,
    default: () => false,
  }),
  /** A review of this run sent the change back over tests; tests alone do so once (row 140). */
  testsSentBack: Annotation<boolean>({ reducer: (_old, value) => value, default: () => false }),
  /** Changed lines of existing tests that the old code passes were sent back; they are so once. */
  testChangesSentBack: Annotation<boolean>({ reducer: (_old, value) => value, default: () => false }),
  // How the tool loop showed the problem before changing code, for the reviewer.
  /** The reviewer's non-blocking remarks on the approved diff, shown with it. */
  reviewSuggestions: Annotation<string[]>({ reducer: (_old, value) => value, default: () => [] }),
  // Issues the reviewer still raised when attempts ran out, shown to the approver.
  reviewObjections: Annotation<string[]>({ reducer: (_old, value) => value, default: () => [] }),
  reproduction: Annotation<string>({
    reducer: (_current, update) => update,
    default: () => "Not tracked: the change was made without tools.",
  }),
  // The command whose failure showed the problem ("" if none); verification runs it again.
  reproductionCommand: Annotation<string>({ reducer: (_current, update) => update, default: () => "" }),
  /** The agent's passing commands for its other test files; verification replays them too (row 113). */
  testCommands: Annotation<string[]>({ reducer: (_current, update) => update, default: () => [] }),
  /** Tests of today's behaviour that passed before the code changed; verification runs them on the old code (limitation 19). */
  recordedTests: Annotation<RecordedTests | null>({ reducer: (_old, value) => value, default: () => null }),
  // What the attempt compared with the old version, when its approved lines changed a dependency.
  comparisons: Annotation<Comparisons | null>({ reducer: (_old, value) => value, default: () => null }),
  /** What the ticket demands and the agent says this change does not meet; the person accepts it or not (row 136). */
  unmet: Annotation<string[]>({ reducer: (_old, value) => value, default: () => [] }),
  /** The agent ended "blocked" and left a change: it is checked and shown, but not tried again. */
  gaveUp: Annotation<boolean>({ reducer: (_old, value) => value, default: () => false }),
  /** The last change that passed verification and was sent back by the reviewer: shown to the person if the budget runs out before a better one. */
  checked: Annotation<CheckedChange | null>({ reducer: (_old, value) => value, default: () => null }),
  /** Why the change shown is an earlier attempt's, when it is. */
  unfinished: Annotation<string>({ reducer: (_old, value) => value, default: () => "" }),
  // Attempts that finished "done" without changing a file, and the last one's summary: when every attempt did, a round answers instead of blocking (row 106).
  unchangedFinishes: Annotation<number>({ reducer: (_current, update) => update, default: () => 0 }),
  unchangedSummary: Annotation<string>({ reducer: (_current, update) => update, default: () => "" }),
});

type GraphState = typeof ExecutionGraphState.State;

/** The prompts a mode actually uses, recorded with every run. */
const promptVersionsFor = (mode: ExecutionAgentMode) => {
  // followUp is recorded only for follow-up rounds (GRAPH_CONTEXT_LOADED).
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { implement, fileFormat, agent, review, reviewer, requirements, followUp, ...shared } = EXECUTION_PROMPTS;
  return mode === "tool_loop"
    ? { ...shared, agent, reviewer, requirements }
    : { ...shared, implement, fileFormat, review };
};

interface ExecutionBudget {
  maxSteps?: number;
  maxTokens?: number;
  maxDurationSeconds?: number;
  /** Share (0 to 1] of what is left that each attempt but the last may use. */
  attemptShare?: number;
}

const positive = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;

const canRetry = (state: typeof ExecutionGraphState.State) =>
  state.attemptNumber < MAX_ATTEMPTS && !state.gaveUp;

/** An unapproved environment the run uses, for the PR body. */
export interface ProposedEnvironment {
  repositoryId: string;
  hash: string;
  checks: Record<string, string[]>;
}

type SetupResult = Awaited<ReturnType<typeof setupWorkspace>>;

const describeFixed = (fixed: FixedEnvironment) =>
  [
    ...(fixed.image ? [`Image: ${fixed.image}`] : []),
    ...(fixed.setup ? [`Setup: ${fixed.setup.join(" ")}`] : []),
    ...Object.entries(fixed.env ?? {}).map(([name, value]) => `Env: ${name}=${value}`),
    ...(fixed.services ?? []).map(
      (service) =>
        `Service: host "${service.name}", image ${service.image}${Object.keys(service.env ?? {}).length ? `, env ${Object.entries(service.env!).map(([name, value]) => `${name}=${value}`).join(" ")}` : ""}`,
    ),
  ].join("\n") || "Nothing.";

/**
 * Sets the workspace up in the repository's environment. With approved
 * checks that is the resolved toolchain as it is. Without, the agent
 * proposes an environment from the project's files (or the proposal an
 * earlier run proved is reused), and setup plus the checks on the unmodified
 * code prove it; a proposal that fails goes back to the agent. A proved
 * proposal is stored on the repository until a person approves it. If none is
 * proven, the run stops (`notFound`): without checks nothing can be verified.
 */
/** Progress of a long build, setup or check, as an event the API shows (see withProgress). */
const reportProgress = (executionId: string): ProgressReporter => (progress) =>
  graphEvent(executionId, "GRAPH_STEP_PROGRESS", progress);

/**
 * The checks that failed before the agent changed anything, which verification
 * lets fail again. In a follow-up round a check that passed when the pull
 * request started is the round's to fix, not an old failure (52f6e03e passed
 * verification with its tests never green).
 */
export const oldFailures = (
  baseline: Array<{ check: string; passed: boolean; output: string }>,
  atStart?: Array<{ check: string; passed: boolean }>,
) => {
  const passedAtStart = new Set(atStart?.filter((result) => result.passed).map((result) => result.check));
  return Object.fromEntries(
    baseline
      .filter((result) => !result.passed && !passedAtStart.has(result.check))
      .map((result) => [result.check, result.output.slice(-2000)]),
  );
};

/** What every setup of a run is given: its limits, its secrets and the repository's cached environment. */
const setupOptionsFor = async (executionId: string, repository: { id: string; executionPolicy: unknown }) => {
  const limits = repository.executionPolicy as RepositoryPolicy | null;
  const timeout = limits?.setupTimeoutSeconds;
  return {
    cacheFor: repository.id,
    secrets: await setupSecretsOf(repository.id),
    testSecrets: await testSecretsOf(repository.id),
    progress: reportProgress(executionId),
    limits,
    ...(timeout ? { setupTimeoutMs: timeout * 1000 } : {}),
  };
};

const prepareEnvironment = async (
  executionId: string,
  repository: Omit<Repository, "encryptedSetupSecrets" | "encryptedTestSecrets">,
  resolution: ToolchainResolution,
  ask: (prompt: RenderedPrompt) => Promise<string>,
  /** The run's own commit; for a follow-up round also the pull request's first base and the target branch's head. */
  commits: { runSha: string; firstBaseSha?: string; targetSha?: string },
  /** `plain`: the toolchain setup starts from; `toolchain` runs in the image it left. */
): Promise<{ toolchain: Toolchain; plain: Toolchain; setup: SetupResult; environmentProposal?: ProposedEnvironment } | { notFound: string }> => {
  await ensureDiskSpace();
  const checksFor = (toolchain: Toolchain) => selectChecks(toolchain, repository.verificationConfig).run;
  const limits = repository.executionPolicy as RepositoryPolicy | null;
  const setupOptions = await setupOptionsFor(executionId, repository);
  // Sets up on another commit, then moves back to the run's own; the fallback event says which.
  const setUpOn = async (toolchain: Toolchain, sha: string, roundSha: string, keepFailedSetup = false) => {
    await graphEvent(executionId, "GRAPH_SETUP_FALLBACK", { setupSha: sha, roundSha });
    await restoreClone(executionId);
    await checkoutCommit(executionId, sha);
    try {
      return await setupWorkspace(executionId, toolchain, checksFor(toolchain), { ...setupOptions, keepFailedSetup });
    } finally {
      await checkoutCommit(executionId, roundSha);
    }
  };
  const done = (toolchain: Toolchain, setup: SetupResult) => ({ toolchain: { ...toolchain, image: setup.image }, plain: toolchain, setup });
  const setUp = async (toolchain: Toolchain) => {
    const own = await setupWorkspace(executionId, toolchain, checksFor(toolchain), { ...setupOptions, keepFailedSetup: true }).catch(async (error) => {
      // Setup that could not run at all (the container, the services) moves a round to the first base.
      if (!(error instanceof SetupFailedError) || !commits.firstBaseSha) throw error;
      return setUpOn(toolchain, commits.firstBaseSha, commits.runSha);
    });
    if (!("setupFailure" in own) || own.setupFailure === undefined) return done(toolchain, own);
    // Setup failed on the run's own commit. A failed setup stops at the failing step, so what later steps need is
    // missing offline: #39's round lacked the test plugin (209831cd), then the packaging plugins (037f4aa3), and a
    // ticket to fix a red main never started (row 111, c94de7dd). So set up where a person's code builds: a round's
    // target branch head (row 108), then the newest first parents, whose build tool and dependencies are almost
    // always the same; the agent's code never runs with network. The agent is still told the failure.
    const { setupFailure } = own;
    const from = commits.targetSha ?? commits.runSha;
    const candidates = [
      ...(from !== commits.runSha ? [from] : []),
      ...(await firstParents(executionId, from, limits?.maxSetupAncestors ?? DEFAULT_SETUP_ANCESTORS)),
    ];
    for (const sha of candidates) {
      const passed = await setUpOn(toolchain, sha, commits.runSha).catch((error) => {
        if (error instanceof SetupFailedError) return undefined;
        throw error;
      });
      if (passed) return done(toolchain, { ...passed, setupFailure });
    }
    // Nothing builds: keep what the run's own setup got (a red check round, 4b2fc2b7, has the tests' plugins there).
    return done(toolchain, await setUpOn(toolchain, commits.runSha, commits.runSha, true));
  };
  // The project's Dockerfile is the image; discovery and setup run in what it builds.
  if (resolution.toolchain.build) {
    const image = await buildEnvironmentImage(
      executionId,
      repository.id,
      resolution.toolchain.build,
      setupOptions.setupTimeoutMs,
      setupOptions.progress,
    );
    await graphEvent(executionId, "GRAPH_ENVIRONMENT_BUILT", { config: resolution.toolchain.build.config, image });
    resolution = { ...resolution, toolchain: { ...resolution.toolchain, image } };
  }
  if (Object.keys(resolution.toolchain.checks).length || !config.executionDiscoveryMaxAttempts)
    return setUp(resolution.toolchain);

  // The image is never the model's choice: the project's, else the default
  // image (which has the common runtimes), and setup installs what it lacks.
  // A model naming images invents tags that do not exist.
  const fixed: FixedEnvironment = {
    image: resolution.toolchain.image,
    ...(resolution.toolchain.setup !== null ? { setup: resolution.toolchain.setup } : {}),
    ...(Object.keys(resolution.toolchain.env).length ? { env: resolution.toolchain.env } : {}),
    ...(resolution.toolchain.services ? { services: resolution.toolchain.services } : {}),
    ...(resolution.toolchain.dependencyFiles ? { dependencyFiles: resolution.toolchain.dependencyFiles } : {}),
  };
  const stored = repository.environmentProposal as unknown as StoredProposal | null;
  const files = discoveryFiles(fsRepoFiles(workspacePath(executionId)), await trackedFiles(executionId));
  let proofs = 0;
  const result = await discoverEnvironment(
    { fixed, stored: stored?.toolchain, storedRationale: stored?.rationale, maxAttempts: config.executionDiscoveryMaxAttempts },
    {
      ask: (lastAttempt) =>
        ask(renderExecutionPrompt("discover", { fixed: describeFixed(fixed), files, lastAttempt })),
      prove: async (proposal) => {
        if (proofs++) await restoreClone(executionId);
        const toolchain = applyProposal(resolution.toolchain, proposal);
        try {
          return await setupWorkspace(executionId, toolchain, checksFor(toolchain), setupOptions);
        } catch (error) {
          if (!(error instanceof SetupFailedError)) throw error;
          return { setupError: error.message, image: toolchain.image, baseline: [], setupOutputs: [], cache: "none" as const };
        }
      },
    },
  );
  await graphEvent(executionId, "GRAPH_ENVIRONMENT_DISCOVERED", {
    proven: result.proven,
    fromStored: result.fromStored,
    rationale: result.rationale,
    attempts: result.attempts,
  });
  // Going on with no checks was blocked at ~3x cost in 3 of 4 runs (fd 3dd2814c, dayjs bd2a1554); the one fix it gave (go-zero 8501e753) is the accepted loss.
  if (!result.proposal || !result.proof) return { notFound: describeNoEnvironment(result.attempts, repository.id) };

  const hash = hashProposal(result.proposal);
  if (stored?.hash !== hash) {
    const proposal: StoredProposal = {
      toolchain: result.proposal,
      rationale: result.rationale,
      executionId,
      proposedAt: new Date().toISOString(),
      hash,
    };
    await prisma.repository.update({
      where: { id: repository.id },
      data: { environmentProposal: proposal as unknown as Prisma.InputJsonObject },
    });
  }
  const toolchain = applyProposal(resolution.toolchain, result.proposal);
  return {
    toolchain: { ...toolchain, image: result.proof.image },
    plain: toolchain,
    setup: result.proof,
    environmentProposal: { repositoryId: repository.id, hash, checks: toolchain.checks },
  };
};

const loadExecutionContext = async (
  state: typeof ExecutionGraphState.State,
) => {
  const execution = await prisma.execution.findUniqueOrThrow({
    where: { id: state.executionId },
    include: {
      repository: true,
      workItem: true,
      project: { include: { agents: true } },
      plans: {
        where: { status: "APPROVED" },
        include: { tasks: true },
        orderBy: { version: "desc" },
        take: 1,
      },
      approvals: {
        where: { type: "PLAN", status: "APPROVED" },
        orderBy: { decidedAt: "desc" },
        take: 1,
      },
    },
  });
  // The worker claims the execution (status RUNNING + lease) before invoking the graph.
  if (execution.status !== "RUNNING")
    throw new NonRetryableError(
      `Execution graph started in unexpected status ${execution.status}`,
    );

  const projectAgent = execution.project.agents[0];
  if (!projectAgent) throw new Error("Project has no implementation agent");
  const agent = agentForRun(projectAgent, execution.models);

  const approvedPlan = execution.plans[0];
  const planTask = approvedPlan?.tasks[0];
  if (!planTask) throw new Error("Approved plan has no task");
  const internalPlan = describeApprovedPlan(approvedPlan, execution.approvals[0], Boolean(execution.parentExecutionId));

  // The commit the plan was made on; a plan submitted through the API has none yet.
  const sourceControl = await sourceControlFor(execution.repository);
  const baseSha =
    execution.baseSha ??
    (await sourceControl.branchHead(execution.repository.defaultBranch));
  const gitToken = await sourceControl.gitToken();

  await cloneWorkspace(execution.id, sourceControl.gitRemote(), baseSha, gitToken);
  const agentMode = config.executionAgentMode;
  const budget = (execution.budget ?? {}) as ExecutionBudget;
  // The repository's limits win over the defaults each execution is created with.
  const policy = execution.repository.executionPolicy as RepositoryPolicy | null;
  const maxSteps = positive(budget.maxSteps ?? policy?.maxAgentSteps, config.agentMaxSteps);
  const maxTokens = positive(budget.maxTokens, 200_000);
  const deadline =
    Date.now() + positive(policy?.maxRunSeconds ?? budget.maxDurationSeconds, 1800) * 1000;
  const attemptShare = Math.min(1, positive(budget.attemptShare, DEFAULT_ATTEMPT_SHARE));
  const calls = resolveAgentCalls(agent);
  const { callModels, reasoningEffort } = calls;

  // The repository's configuration or the project's own definition decides
  // the image, setup step and checks; nothing is chosen per language.
  const resolution = resolveToolchain(
    fsRepoFiles(workspacePath(execution.id)),
    execution.repository.verificationConfig,
  );
  await graphEvent(execution.id, "GRAPH_TOOLCHAIN_RESOLVED", {
    source: resolution.source,
    reason: resolution.reason,
    notes: resolution.notes,
    image: resolution.toolchain.image,
    ...(resolution.toolchain.build ? { build: resolution.toolchain.build } : {}),
    setup: resolution.toolchain.setup !== null,
    checks: Object.keys(resolution.toolchain.checks),
  });
  // Discovery's model calls count against this execution's budget.
  const ask = (prompt: RenderedPrompt) =>
    askAgent({ ...state, ...calls, maxTokens }, prompt);
  // Later commands run in the snapshot taken after setup and the baseline checks.
  const root = execution.parentExecutionId
    ? await prisma.execution.findUnique({ where: { id: execution.parentExecutionId }, select: { baseSha: true } })
    : null;
  const prepared = await prepareEnvironment(
    execution.id,
    execution.repository,
    resolution,
    ask,
    root?.baseSha
      ? {
          runSha: baseSha,
          firstBaseSha: root.baseSha,
          // The clone fetched the target branch, so its head is there; no head read just skips that fallback.
          targetSha: await sourceControl.branchHead(execution.repository.defaultBranch).catch(() => undefined),
        }
      : { runSha: baseSha },
  );
  if ("notFound" in prepared) return { lastFailure: prepared.notFound, route: "blocked" as GraphRoute };
  const { environmentProposal } = prepared;
  let { toolchain, setup } = prepared;
  const started = execution.parentExecutionId
    ? await prisma.executionEvent.findFirst({
        where: { executionId: execution.parentExecutionId, type: "GRAPH_BASELINE_CHECKED" },
        orderBy: { sequence: "desc" },
      })
    : null;
  const failingBefore = oldFailures(setup.baseline, (started?.payload as { results?: { check: string; passed: boolean }[] } | null)?.results);
  await graphEvent(execution.id, "GRAPH_BASELINE_CHECKED", {
    results: setup.baseline.map(({ check, passed }) => ({ check, passed })),
    failing: setup.baseline.filter((result) => !result.passed).map((result) => result.check),
    environmentSnapshot: setup.cache,
    ...("setupFailure" in setup && setup.setupFailure !== undefined ? { setupFailed: true } : {}),
  });

  await prisma.execution.update({
    where: { id: execution.id },
    data: { baseSha },
  });
  // A round's plan is the first change's, whose lines are already on its branch.
  const lines = execution.parentExecutionId ? [] : storedPlan(approvedPlan).dependencyChanges;
  let dependencies: InstalledDependencies | undefined;
  if (lines.length) {
    const result = await installDependencies(execution.id, {
      baseSha,
      lines,
      toolchain: prepared.plain,
      policy,
      checks: selectChecks(prepared.plain, execution.repository.verificationConfig).run,
      options: await setupOptionsFor(execution.id, execution.repository),
      before: setup,
    });
    if ("failed" in result) return { lastFailure: result.failed, route: "blocked" as GraphRoute };
    dependencies = result.installed;
    setup = result.setup;
    toolchain = { ...toolchain, image: setup.image };
    await graphEvent(execution.id, "GRAPH_DEPENDENCIES_INSTALLED", {
      command: dependencies.command,
      lines: lines.map(describeDependencyChange),
      files: dependencies.files.map(({ file, added, removed }) => `${file} (+${added} −${removed})`),
      ...(dependencies.broken.length ? { nowFailing: dependencies.broken } : {}),
      ...(dependencies.leftOut.length ? { leftOut: dependencies.leftOut.slice(0, 20) } : {}),
    });
  }
  // A follow-up round's ticket also carries the feedback it addresses.
  const ownTests = root?.baseSha
    ? (await committedChangesSince(execution.id, root.baseSha)).filter((change) => isTestFile(toolchain, change.file))
    : [];
  const own = ticketOf(execution);
  // A round's plan is a copy of its root's, so it carries the type the root was approved with.
  const taskType = execution.taskType ?? storedPlan(approvedPlan).taskType ?? undefined;
  const { ticket, followUpPrompt } = await followUpTicket(execution, `${own.title}\n${own.description ?? ""}`, ownTests);
  await graphEvent(execution.id, "GRAPH_CONTEXT_LOADED", {
    repositoryId: execution.repositoryId,
    workItemId: execution.workItemId,
    planTaskId: planTask.id,
    taskType: taskType ?? "change",
    agentMode,
    budget: { maxSteps, maxTokens, maxDurationSeconds: (deadline - Date.now()) / 1000, attemptShare },
    promptVersions: { ...promptVersionsFor(agentMode), ...(followUpPrompt ? { followUp: followUpPrompt } : {}) },
    ...(Object.keys(callModels).length
      ? { callModels: Object.fromEntries(Object.entries(callModels).map(([name, entry]) => [name, `${entry.provider}/${entry.model}`])) }
      : {}),
    ...(Object.keys(reasoningEffort).length ? { reasoningEffort } : {}),
  });
  // The plan the run follows (the approved one), under the event the reviewer eval reads.
  await graphEvent(execution.id, "GRAPH_INTERNAL_PLAN_CREATED", {
    internalPlan,
    planVersion: approvedPlan.version,
  });

  return {
    baseSha,
    planTaskId: planTask.id,
    internalPlan,
    // The first change's requirements are already met on the PR; a round answers its feedback, not them.
    requirements: execution.parentExecutionId ? [] : storedPlan(approvedPlan).requirements,
    ...calls,
    ticket,
    taskType,
    agentMode,
    maxSteps,
    maxTokens,
    deadline,
    attemptShare,
    toolchain,
    setupOutputs: setup.setupOutputs,
    failingBefore,
    environmentProposal,
    dependencies,
    environment: [
      describeEnvironment(
        toolchain,
        selectChecks(toolchain, execution.repository.verificationConfig).run,
        agentMode === "tool_loop",
        Object.keys(failingBefore),
        "setupFailure" in setup ? setup.setupFailure : undefined,
      ),
      ...(dependencies ? [describeForAgent(agentMode === "tool_loop" ? dependencies : { ...dependencies, old: undefined })] : []),
    ].join("\n"),
  };
};

const requireToolchain = (state: GraphState) => {
  if (!state.toolchain) throw new Error("Execution graph is missing the toolchain");
  return state.toolchain;
};

const inspectRepository = async (state: typeof ExecutionGraphState.State) => {
  if (!state.ticket) throw new Error("Execution graph is missing ticket");
  const { repository } = await prisma.execution.findUniqueOrThrow({
    where: { id: state.executionId },
    include: { repository: true },
  });
  const repoContext = await collectRepoContext(
    workspacePath(state.executionId),
    state.ticket,
    requireToolchain(state),
    instructionsOf(repository),
  );
  await graphEvent(state.executionId, "GRAPH_REPOSITORY_INSPECTED", {
    fileTreeCount: repoContext.fileTree.length,
    selectedFiles: repoContext.selectedFiles,
    toolchain: describeToolchain(requireToolchain(state)),
  });
  return { repoContext };
};

const startAttempt = async (state: GraphState) => {
  if (!state.planTaskId || !state.ticket) {
    throw new Error("Execution graph is missing task context");
  }
  const attemptNumber = state.attemptNumber + 1;
  // A run that resumes after a crash re-runs the interrupted attempt; the
  // record it left behind is closed, and numbering continues after it.
  await prisma.taskAttempt.updateMany({
    where: { planTaskId: state.planTaskId, status: "RUNNING" },
    data: { status: "CANCELED", error: "Interrupted; the attempt was run again.", completedAt: new Date() },
  });
  const previous = await prisma.taskAttempt.aggregate({
    where: { planTaskId: state.planTaskId },
    _max: { number: true },
  });
  const attempt = await prisma.taskAttempt.create({
    data: {
      planTaskId: state.planTaskId,
      number: (previous._max.number ?? 0) + 1,
      workspaceId: state.executionId,
    },
  });
  await graphEvent(state.executionId, "GRAPH_ATTEMPT_STARTED", {
    attemptId: attempt.id,
    attemptNumber,
    agentMode: state.agentMode,
    promptVersions: promptVersionsFor(state.agentMode),
  });
  return { attempt, attemptNumber, ticket: state.ticket };
};

const implementChange = async (state: GraphState) => {
  const { attempt, attemptNumber, ticket } = await startAttempt(state);

  const raw = await askAgent(
    state,
    renderExecutionPrompt("implement", {
      ticket,
      environment: state.environment ?? "Unknown.",
      internalPlan: state.internalPlan || "No internal plan was produced.",
      repoContext:
        state.repoContext?.summary ?? "No repository context was collected.",
      lastFailure: state.lastFailure || "None",
      fileBlockFormat: FILE_BLOCK_FORMAT,
    }),
  );
  const parsed = parseAgentOutput(raw);

  // A malformed reply is a failed attempt the model can correct, not a crash
  // of the whole run. Parsing is pure, so nothing has been written yet.
  const formatError = fileActionsError(raw, parsed.actions);
  if (formatError) {
    await prisma.taskAttempt.update({
      where: { id: attempt.id },
      data: {
        status: "FAILED",
        error: `${formatError}\n--- model reply (tail) ---\n${raw.slice(-4000)}`,
        completedAt: new Date(),
      },
    });
    await graphEvent(state.executionId, "GRAPH_OUTPUT_REJECTED", {
      attemptId: attempt.id,
      attemptNumber,
      reason: formatError,
    });
    return {
      attemptNumber,
      attemptId: attempt.id,
      lastFailure: `Your previous reply was rejected: ${formatError}. ${FILE_BLOCK_FORMAT}`,
      route: (attemptNumber < MAX_ATTEMPTS ? "retry" : "blocked") as GraphRoute,
    };
  }

  // Each attempt starts from the base commit, so a retry never builds on a
  // failed attempt's edits (and files it added don't linger), nor an attempt
  // re-run after a crash on its own partial edits.
  await resetWorkspace(state.executionId);
  writeActionsToRoot(
    parsed.actions,
    path.resolve(config.workspaceRoot, state.executionId),
  );

  return {
    attemptNumber,
    attemptId: attempt.id,
    route: "implemented" as GraphRoute,
  };
};

const MAX_EVENT_TEXT_CHARS = 2000;
const MAX_EVENT_PREVIEW_CHARS = 500;

/** Why an attempt ended without a usable change, as feedback for the next one. */
const LOOP_FAILURES: Record<Exclude<AgentStopReason, "done">, string> = {
  blocked: "The agent declined the ticket",
  max_steps: "The agent ran out of steps",
  max_tokens: "The execution's token budget ran out",
  timeout: "The execution's time budget ran out",
  stuck: "The agent kept repeating calls that showed nothing new",
  no_finish: "The agent stopped without finishing",
};
const ATTEMPT_SHARE_FAILURES = {
  max_tokens: "The attempt used its share of the token budget",
  timeout: "The attempt used its share of the time budget",
};
const KEPT_CHANGES =
  "The changes the previous attempt made are kept in the repository: check them and continue from them.";
const RESET_CHANGES =
  "The repository is back at the unmodified code: none of the previous attempt's changes are kept.";

/**
 * The budget ran out while a later attempt was at work: the earlier change that passed verification goes to the
 * person with the reviewer's objections, instead of being lost with the run. Of 8 runs that ended this way, 4 had one.
 * Nothing (the run blocks) when it does not come back exactly as it was checked.
 */
const showChecked = async (state: GraphState, checked: CheckedChange, why: string, attemptNumber: number) => {
  const { change, attemptId, verification, comparisons, reviewObjections, reviewSuggestions } = checked;
  try {
    await putChangeBack(state.executionId, change);
  } catch (error) {
    if (!(error instanceof ChangeNotRestoredError)) throw error;
    console.error(`Attempt ${checked.attemptNumber}'s change of ${state.executionId} is not shown: ${describeError(error)}`);
    return null;
  }
  return {
    attemptId,
    verification,
    comparisons,
    reviewObjections,
    reviewSuggestions,
    unfinished: `${why} in attempt ${attemptNumber}, before this was settled. This is the change of attempt ${checked.attemptNumber}, which passed verification.`,
    route: "artifact" as GraphRoute,
  };
};

const NO_GIT = "git is not installed where your commands run, so git diff and git status fail there. To look at your change, read the files you changed.";

/**
 * Tool-loop alternative to implement_change: the agent edits the workspace
 * through sandbox tools until it calls finish or a budget runs out. The
 * policy, verification and review nodes still run after it.
 */
// Declared: newer TypeScript versions cannot infer it (TS7023, the graph's node types refer back to it).
const agentLoop = async (state: GraphState): Promise<typeof ExecutionGraphState.Update> => {
  const { attempt, attemptNumber, ticket } = await startAttempt(state);
  // Each attempt starts from the base commit, as in single-shot mode, unless
  // the last one was only stopped by its share of the budget.
  if (!state.keepChanges) await resetWorkspace(state.executionId);

  const execution = await prisma.execution.findUniqueOrThrow({
    where: { id: state.executionId },
    include: { repository: true },
  });
  const toolchain = requireToolchain(state);
  const ctx = await executionToolContext(state.executionId, execution.repository, toolchain, state.failingBefore);
  ctx.cases = casesOf(state.internalPlan, state.requestedTests);
  const { notRequiredFor, needsNewTest, plannedFiles, recordsBehaviour } = taskTypeGates(state.taskType, state.internalPlan);
  ctx.reproduction.notRequiredFor = notRequiredFor;
  ctx.needsNewTest = needsNewTest;
  ctx.plannedFiles = plannedFiles;
  // A kept change already altered the code: what it recorded before that stays, and nothing more can be.
  if (recordsBehaviour)
    ctx.behaviour = state.keepChanges
      ? { recorded: state.recordedTests ?? undefined, open: (await changedFiles(state.executionId)).some((file) => !isTestFile(toolchain, file) && ctx.isBaseFile(file)) }
      : {};
  // A follow-up round with review bots' findings answers each one (roadmap Phase 7, step 10).
  if (execution.parentExecutionId) ctx.findings = await roundFindings(state.executionId, state.keepChanges);
  const policy = execution.repository.executionPolicy as RepositoryPolicy | null;
  const secrets = await testSecretsOf(execution.repository.id);
  const old = state.dependencies?.old && oldVersionFor(state.executionId, toolchain, state.dependencies.old, policy, secrets, state.keepChanges ? state.comparisons : null);
  ctx.oldVersion = old?.side;
  const tools = [...SANDBOX_TOOLS, ...(ctx.findings?.length ? [ANSWER_FINDING_TOOL] : []), ...(old ? [COMPARE_VERSIONS_TOOL] : [])];
  const recorder = prismaToolCallRecorder(attempt.id);
  const prompt = renderExecutionPrompt("agent", {
    ticket,
    ...taskTypeVariables(state.taskType),
    behaviourFirst: recordsBehaviour ? BEHAVIOUR_FIRST : "Not asked for on this ticket.",
    internalPlan: state.internalPlan || "No internal plan was produced.",
    cases: describeCases(ctx.cases),
    // File list only: the agent reads what it needs, instead of every step
    // re-sending the selected files' contents.
    repoOverview:
      state.repoContext?.overview ?? "No repository overview was collected.",
    lastFailure: state.lastFailure
      ? [state.lastFailure, state.keepChanges ? KEPT_CHANGES : RESET_CHANGES, state.keepChanges ? describeKeptAnswers(ctx.findings) : ""].filter(Boolean).join("\n\n")
      : "None",
    environment: state.environment ?? "Unknown.",
    instructions: state.repoContext?.instructions ?? "None are configured for this repository.",
  });

  // The loop may use what is left of the execution's budget after planning
  // and any earlier attempts. Every attempt but the last also gets a share
  // of it as a soft limit, so a retry still has room: past it, an attempt
  // with no changes stops, and one with changes is told to wrap up.
  const usedBefore = await executionTokensUsed(state);
  const tokensLeft = Math.max(0, state.maxTokens - usedBefore);
  const timeLeft = Math.max(0, state.deadline - Date.now());
  const attemptBudget = {
    maxSteps: state.maxSteps,
    maxTokens: tokensLeft,
    deadline: state.deadline,
    soft:
      attemptNumber < MAX_ATTEMPTS
        ? {
            maxTokens: attemptAllowance(tokensLeft, attemptNumber, MAX_ATTEMPTS, state.attemptShare),
            deadline: Date.now() + attemptAllowance(timeLeft, attemptNumber, MAX_ATTEMPTS, state.attemptShare),
          }
        : undefined,
  };
  const steps: AgentStep[] = [];
  await startSandbox(state.executionId, toolchain, policy, secrets);
  let outcome: Awaited<ReturnType<typeof runAgentLoop>>;
  try {
    outcome = await runAgentLoop(
      {
        system: prompt.system,
        task: (await gitIsMissing(state.executionId)) ? `${prompt.user}\n\n${NO_GIT}` : prompt.user,
        tools,
        budget: attemptBudget,
      },
      {
        generate: (request) => askAgentWithTools(state, request, prompt.version),
        runTool: (call) => runRecordedTool(ctx, call, recorder, tools),
        hasChanges: async () => (await changedFiles(state.executionId)).length > 0,
        // One event per model call; full tool input and output are in ToolCall.
        onStep: async (step) => {
          steps.push(step);
          await stopIfCanceled(state.executionId);
          await graphEvent(state.executionId, "GRAPH_AGENT_STEP", {
            attemptId: attempt.id,
            attemptNumber,
            step: step.step,
            promptVersion: prompt.version,
            text: step.text.slice(0, MAX_EVENT_TEXT_CHARS),
            usage: step.usage,
            toolCalls: step.toolCalls.map(({ call, outcome: result }) => ({
              name: call.name,
              status: result.status,
              input: JSON.stringify(call.arguments).slice(0, MAX_EVENT_PREVIEW_CHARS),
              output: result.output.slice(0, MAX_EVENT_PREVIEW_CHARS),
            })),
          });
        },
      },
    );
  } finally {
    await stopSandbox(state.executionId);
    await old?.stop();
  }

  const tokensUsed = usedBefore + outcome.usage.inputTokens + outcome.usage.outputTokens;
  await graphEvent(state.executionId, "GRAPH_AGENT_FINISHED", {
    attemptId: attempt.id,
    attemptNumber,
    stopReason: outcome.stopReason,
    summary: outcome.summary.slice(0, MAX_EVENT_TEXT_CHARS),
    steps: outcome.steps,
    usage: outcome.usage,
    attemptBudget: {
      maxTokens: attemptBudget.maxTokens,
      maxDurationSeconds: Math.round(timeLeft / 1000),
      shareTokens: attemptBudget.soft?.maxTokens,
    },
    tokensUsed,
  });

  const attemptLog = describeAttempt(steps);
  // Running out of this attempt's share, not of the execution's budget,
  // leaves room for another attempt.
  const executionSpent =
    (outcome.stopReason === "max_tokens" && tokensUsed >= state.maxTokens) ||
    (outcome.stopReason === "timeout" && Date.now() >= state.deadline);
  const changed = await changedFiles(state.executionId);
  await saveFindingAnswers(ctx.findings);
  let failure: string;
  let keepChanges = false;
  let unchanged = {};
  const recordedTests = ctx.behaviour?.recorded ?? null;
  const comparisons = ctx.oldVersion ? { made: ctx.oldVersion.made, notNeeded: ctx.oldVersion.notNeeded } : null;
  // Giving up with changed code used to delete it, however near it was (725cdd76, 80 of 81 files right). Only a test left behind is no change to show.
  const gaveUp = outcome.stopReason === "blocked" && changed.some((file) => !isTestFile(toolchain, file));
  const unmet = outcome.notMet?.length ? outcome.notMet : gaveUp ? [outcome.summary] : [];
  if (outcome.stopReason === "done" || gaveUp) {
    // Every finding answered and none needed a change: the answers are the round's result.
    if (!changed.length && onlyAnswers(ctx.findings)) {
      await prisma.taskAttempt.update({ where: { id: attempt.id }, data: { status: "COMPLETED", completedAt: new Date() } });
      return { attemptNumber, attemptId: attempt.id, attemptLog, keepChanges, route: "answered" as GraphRoute };
    }
    // Approved dependency lines can be the whole change: the checks and the review then judge the code as it is.
    if (changed.length > 0 || state.dependencies) {
      const codeChanged = changed.some((file) => !isTestFile(toolchain, file));
      const reproduction =
        describeReproduction(ctx.reproduction, codeChanged) +
        describeBehaviour(ctx, codeChanged) +
        (ctx.cases.report ? `\n${ctx.cases.report}` : "") +
        describeUnmetForReviewer(unmet);
      // Continuing from kept changes, the command that showed the problem may be the last attempt's.
      const reproductionCommand = ctx.reproduction.command ?? (state.keepChanges ? state.reproductionCommand : "");
      const testFiles = changed.filter((file) => isTestFile(toolchain, file));
      const testCommands = [
        ...new Set([
          ...(state.keepChanges ? state.testCommands : []),
          ...otherTestCommands(ctx.reproduction.passed, testFiles, reproductionCommand, changed.filter((file) => !testFiles.includes(file))),
        ]),
      ].filter((command) => command !== reproductionCommand);
      return { attemptNumber, attemptId: attempt.id, attemptLog, keepChanges, reproduction, reproductionCommand, testCommands, recordedTests, comparisons, unmet, gaveUp, route: "implemented" as GraphRoute };
    }
    failure = `The agent called finish without changing any files: ${outcome.summary}`;
    unchanged = { unchangedFinishes: state.unchangedFinishes + 1, unchangedSummary: outcome.summary };
  } else if ((outcome.stopReason === "max_tokens" || outcome.stopReason === "timeout") && !executionSpent) {
    // Stopped part-way, not wrong: the next attempt continues from these
    // changes with a fresh conversation instead of redoing them.
    keepChanges = changed.length > 0;
    failure = `${ATTEMPT_SHARE_FAILURES[outcome.stopReason]}: ${outcome.summary}`;
  } else {
    // Going in circles says nothing against the code already written.
    keepChanges = outcome.stopReason === "stuck" && changed.length > 0;
    failure = `${LOOP_FAILURES[outcome.stopReason]}: ${outcome.summary}`;
  }
  await prisma.taskAttempt.update({
    where: { id: attempt.id },
    data: { status: "FAILED", error: failure, completedAt: new Date() },
  });
  // A refusal is the agent's decision, and an exhausted execution budget
  // cannot recover; only a per-attempt failure is worth another attempt.
  const final = outcome.stopReason === "blocked" || executionSpent || attemptNumber >= MAX_ATTEMPTS;
  // Not in a round with findings: its stored answers are the last attempt's, not that change's. The next round carries them.
  const shown =
    executionSpent && state.checked && !ctx.findings?.length
      ? await showChecked(state, state.checked, LOOP_FAILURES[outcome.stopReason === "timeout" ? "timeout" : "max_tokens"], attemptNumber)
      : null;
  return {
    attemptNumber,
    attemptId: attempt.id,
    lastFailure: failure,
    recordedTests: keepChanges ? recordedTests : null,
    comparisons: keepChanges ? comparisons : null,
    attemptLog,
    keepChanges,
    unmet: [],
    gaveUp: false,
    ...unchanged,
    route: (final ? "blocked" : "retry") as GraphRoute,
    ...shown,
  };
};

const enforceRepositoryPolicy = async (
  state: typeof ExecutionGraphState.State,
) => {
  const execution = await prisma.execution.findUniqueOrThrow({
    where: { id: state.executionId },
    include: { repository: true },
  });
  const toolchain = requireToolchain(state);
  const diff = await changes(state.executionId);
  const files = diff.map((change) => change.file);
  // An existing test file may gain lines (a new test added to the project's list); nothing else.
  // In a follow-up round "existing" means before the PR: tests the PR added are the agent's own.
  const lockedAt = await lockedTestsCommit(state.executionId);
  const locked = lockedAt === "HEAD" ? undefined : new Set(await trackedFiles(state.executionId, lockedAt));
  const testChanges = locked ? diff.filter((change) => locked.has(change.file)) : diff;
  const approved = await approvedTestChanges(state.executionId);
  const extended = new Set<string>();
  for (const change of testChanges)
    if (change.status === "M" && isTestFile(toolchain, change.file)) {
      const now = (await runDocker(state.executionId, ["cat", "--", change.file])).stdout;
      const base = await baseFileContent(state.executionId, change.file, lockedAt);
      if (onlyAddsLines(withoutApprovedLines(base, change.file, approved), now)) extended.add(change.file);
    }
  const { plannedFiles } = taskTypeGates(state.taskType, state.internalPlan);
  const policy = execution.repository.executionPolicy as RepositoryPolicy | null;
  const violation =
    checkRepositoryPolicy(
      files,
      { ...policy, protectedPaths: lockedPaths(policy, toolchain) },
    ) ??
    checkExistingTests(testChanges, (file) => isTestFile(toolchain, file), (file) => extended.has(file)) ??
    (plannedFiles && checkPlannedFiles(files, plannedFiles, (file) => isTestFile(toolchain, file)));

  if (violation) {
    if (!state.attemptId) throw new Error("Execution graph is missing attempt");
    await prisma.taskAttempt.update({
      where: { id: state.attemptId },
      data: { status: "FAILED", error: violation, completedAt: new Date() },
    });
    await graphEvent(state.executionId, "GRAPH_POLICY_FAILED", {
      attemptId: state.attemptId,
      attemptNumber: state.attemptNumber,
      files,
      reason: violation,
    });
    return {
      lastFailure: violation,
      route: (canRetry(state) ? "retry" : "blocked") as GraphRoute,
    };
  }

  await graphEvent(state.executionId, "GRAPH_POLICY_PASSED", { files });
  return { route: "verify" as GraphRoute };
};

/** A "fixed" answer whose test was not shown to fail without the change and pass with it. */
interface UnprovenFinding {
  feedbackId: string;
  number: number;
  test: string;
  why: string;
  note: string | null;
}

/**
 * Runs each "fixed" finding's own test command with the change, where it
 * must pass, and with only the change's test files, where it must fail: an
 * answer is "fixed" only if its test shows the finding. On dynamic-csv PR #38
 * a round answered "fixed" twice with a test that passed on the old code too
 * (2026-11-26). Runs nothing when no finding was answered "fixed".
 */
const unprovenFindingTests = async (
  executionId: string,
  toolchain: Toolchain,
  setupOutputs: string[],
  policy: RepositoryPolicy | null,
  secrets: Record<string, string>,
  report: ProgressReporter,
): Promise<UnprovenFinding[]> => {
  const fixed = await prisma.executionFeedback.findMany({ where: { addressedByExecutionId: executionId, fromBot: true, verdict: "FIXED" } });
  if (!fixed.length) return [];
  const numbers = new Map((await roundFindings(executionId)).map((finding) => [finding.feedbackId, finding.number]));
  // One verification per state for all the round's commands: each call starts the repository's services again (row 86).
  const runAll = async (commands: string[]) =>
    (await verifyWorkspace(executionId, toolchain, { run: commands.map((command, i) => ({ name: `finding test ${i + 1}`, command: ["sh", "-c", command] })), unavailable: [] }, [], report, policy, secrets, true)).results;
  const unproven: UnprovenFinding[] = [];
  const found = (item: (typeof fixed)[number], why: string) =>
    unproven.push({ feedbackId: item.id, number: numbers.get(item.id) ?? 0, test: /\(test: (.+)\)$/.exec(item.verdictNote ?? "")?.[1] ?? "its test", why, note: item.verdictNote });
  const runnable = fixed.filter((item) => item.testCommand);
  for (const item of fixed) if (!item.testCommand) found(item, "has no command to run it");
  const withChange = runnable.length ? await runAll(runnable.map((item) => item.testCommand as string)) : [];
  const candidates = runnable.filter((item, i) => {
    if (!withChange[i].passed) found(item, `fails with your change (command: ${item.testCommand})`);
    return withChange[i].passed;
  });
  if (!candidates.length) return unproven;
  const without = await withPartialChange(executionId, (file) => isTestFile(toolchain, file), async () => {
    // Build output from the changed code must not stand in for the old sources.
    await prepareVerification(executionId, toolchain.image, setupOutputs);
    const results = await runAll(candidates.map((item) => item.testCommand as string));
    return candidates.map((item, i) => [item, results[i]] as const);
  });
  // Failing once without the change counts as shown: the test can see the finding.
  for (const [item, result] of without)
    if (result.passed && !result.flaky) found(item, `passes without your change to the files that are not tests (command: ${item.testCommand})`);
  return unproven;
};

/**
 * Proof that a changed test still tests: with only that file's change, on the
 * code as it was, a check must fail. A weakened or emptied assertion passes
 * there, in any language. `changed` lists the approved lines the change took
 * out; `rejected` the files whose new version passes on the old code, sent
 * back once with the change kept; `unproven` those no check can judge, which the
 * reviewer and the person are told about, as for one rejected again.
 * Lines only added to the file are left out, or a new failing test beside a weakened line would hide it.
 * shortcut: a line changed into several is cut to one, which mostly fails to build and so counts as shown; the
 * person reads the diff. A follow-up round is
 * not proven, since its base already holds the new behaviour.
 */
const proveTestChanges = async (
  executionId: string,
  toolchain: Toolchain,
  checks: ReturnType<typeof selectChecks>,
  state: { setupOutputs: string[]; failingBefore: Record<string, string>; dependencies?: InstalledDependencies },
  policy: RepositoryPolicy | null,
  secrets: Record<string, string>,
  report: ProgressReporter,
  round: boolean,
) => {
  const approved = await approvedTestChanges(executionId);
  const changed: TestLineChange[] = [];
  const rejected: string[] = [];
  const unproven: string[] = [];
  if (!approved.length) return { changed, rejected, unproven };
  const modified = new Set((await changes(executionId)).filter((change) => change.status === "M").map((change) => change.file));
  const lockedAt = await lockedTestsCommit(executionId);
  for (const file of new Set(approved.map((change) => change.file))) {
    if (!modified.has(file)) continue;
    const now = (await runDocker(executionId, ["cat", "--", file])).stdout;
    const base = await baseFileContent(executionId, file, lockedAt);
    if (onlyAddsLines(base, now)) continue;
    changed.push(...approved.filter((change) => change.file === file));
    if (round) continue;
    // The code as it was already has the new versions, and a line that expects their result passes there.
    if (state.dependencies) {
      unproven.push(file);
      continue;
    }
    const replaced = withoutAddedHunks(base, await zeroContextDiff(executionId, file));
    const { results } = await withPartialChange(executionId, (candidate) => candidate === file, async () => {
      await reclaimPaths(executionId, [file]);
      await fs.writeFile(path.join(workspacePath(executionId), file), replaced, "utf8");
      // Build output from the changed code must not stand in for the old sources.
      await prepareVerification(executionId, toolchain.image, state.setupOutputs);
      return verifyWorkspace(executionId, toolchain, checks, Object.keys(state.failingBefore), report, policy, secrets);
    });
    if (results.some((result) => !result.passed && !result.failingBefore && !result.unavailable)) continue;
    // A check that was red before cannot show a new failure, and without checks nothing can.
    if (!checks.run.length || Object.keys(state.failingBefore).length) unproven.push(file);
    else rejected.push(file);
  }
  return { changed, rejected, unproven };
};

export const describeRejectedTestChanges = (files: string[], lines: TestLineChange[]) =>
  [
    `Your change to these existing tests is not shown to test the new behaviour: with only the test file changed, on the code as it was before your change, every check still passes: ${files.join(", ")}.`,
    "Either a line you changed must expect the new result exactly, so the old code fails it, or, if it did not need to change (for example the same value written another way), leave it exactly as it was. If the approved plan takes an old expectation out and another test of yours checks the new result, leave the lines as they are and finish again: the reviewer and the person approving the change are told. The lines as they were:",
    ...lines.filter((line) => files.includes(line.file)).map((line) => `- ${line.file} line ${line.line}: ${line.text.trim()}`),
  ].join("\n");

/** For the reviewer: a doubt to judge, not a verdict. In all 9 runs where this had fired, the edits were harmless (read 2027-01-02). */
export const describeUnprovenTestsForReviewer = (verification: unknown) => {
  const { unprovenTests = [] } = (verification ?? {}) as { unprovenTests?: string[] };
  return unprovenTests.length
    ? `- Changed lines in these existing test files were not seen to fail on the old code: ${unprovenTests.join(", ")}. Compare each with the line it replaces. It is an issue when the new result is now checked less exactly, by that line and by the tests the diff adds; it is none when the same value is written another way, or when the approved plan takes the old expectation out and another test checks the new result.`
    : "";
};

/** A "not changed" answer to a finding whose code the final diff edits goes to the person: run_command edits pass answer_finding's check (row 101). */
const contradictedAnswers = async (executionId: string) => {
  for (const finding of await roundFindings(executionId, true)) {
    if (finding.answer?.verdict !== "not_changed" || !finding.location) continue;
    if (!touchesFinding(await changedLines(executionId, finding.location.path), finding.location)) continue;
    await prisma.executionFeedback.update({
      where: { id: finding.feedbackId },
      data: { verdict: "NEEDS_DECISION", verdictNote: `The change edits the code this finding names (${describeLocation(finding.location)}), but the agent's answer was "not changed": ${finding.answer.reason}`, testCommand: null },
    });
  }
};

export const describeRemovedRecord = (proof: { why?: string }) =>
  `The tests you wrote before the change must show that results stay the same, but ${proof.why}. Keep them there under the same name.`;

export const describeUnprovenFindings = (unproven: Pick<UnprovenFinding, "number" | "test" | "why">[]) =>
  [
    'Your answer "fixed" to these findings is not shown by its test:',
    ...unproven.map((item) => `- Feedback ${item.number}: the test "${item.test}" ${item.why}.`),
    'A "fixed" answer needs a test that fails on the code without your change because of what the finding describes, and passes with it. Write that test, or answer "not_changed" or "needs_decision", and call answer_finding again with the command that runs only that test.',
  ].join("\n");

const verifyChange = async (state: typeof ExecutionGraphState.State) => {
  if (!state.attemptId) throw new Error("Execution graph is missing attempt");

  const execution = await prisma.execution.findUniqueOrThrow({
    where: { id: state.executionId },
    include: { repository: true },
  });
  await prisma.execution.updateMany({
    where: { id: state.executionId, status: { not: "CANCELED" } },
    data: { status: "VERIFYING" },
  });
  const toolchain = requireToolchain(state);
  // Checks judge only the diff: nothing hidden from it may influence them.
  await prepareVerification(state.executionId, toolchain.image, state.setupOutputs);
  const checks = selectChecks(toolchain, execution.repository.verificationConfig);
  // The agent's own test runs too, after the repository's checks have built the change.
  // The first command must pass, as before; the others are evidence for the reviewer, as a command the agent
  // ran by hand may need what its sandbox had (CLAUDE.md mistake 11), and failing one must not block a correct fix.
  const first = agentTestCheck({ command: state.reproductionCommand });
  const others = [...state.testCommands.map((command) => agentTestCheck({ command })!), ...recordedChecks(state.recordedTests)];
  const agentTests = [
    ...(first ? [first] : []),
    ...others.filter((test, index) => test.name !== first?.name && others.findIndex((other) => other.name === test.name) === index).map((test) => ({ ...test, optional: true })),
  ];
  const runsAlready = (command: string[]) => checks.run.some((check) => check.command.join(" ") === command.join(" ") || check.command.join(" ") === command[2]);
  // The failed check's whole output goes to the attempt's artifacts, never into the graph's state.
  const { failure, ...verification } = await verifyWorkspace(
    state.executionId,
    toolchain,
    { ...checks, run: [...checks.run, ...agentTests.filter((test) => !runsAlready(test.command))] },
    Object.keys(state.failingBefore),
    reportProgress(state.executionId),
    execution.repository.executionPolicy as RepositoryPolicy | null,
    await testSecretsOf(execution.repository.id),
  );

  if (!verification.passed) {
    if (failure)
      await keepFailedCheck(state.executionId, state.attemptId, toolchain, failure, execution.repository.executionPolicy as RepositoryPolicy | null);
    // The lines that name the failure, not only the output's end (row 87).
    const lastFailure = failure ? describeFailedCheck(failure.script, failure.output) : JSON.stringify(verification.results).slice(-10000);
    await prisma.taskAttempt.update({
      where: { id: state.attemptId },
      data: { status: "FAILED", error: lastFailure, completedAt: new Date() },
    });
    await graphEvent(state.executionId, "GRAPH_VERIFICATION_FAILED", {
      attemptId: state.attemptId,
      attemptNumber: state.attemptNumber,
    });
    return {
      lastFailure,
      verification,
      route: canRetry(state) ? "retry" : "blocked",
    };
  }

  const recorded = await proveRecordedTests(
    state.executionId,
    toolchain,
    state.recordedTests,
    verification.results,
    checks.run,
    state.setupOutputs,
    execution.repository.executionPolicy as RepositoryPolicy | null,
    await testSecretsOf(execution.repository.id),
    reportProgress(state.executionId),
  );
  if (recorded.proof && !recorded.proof.proven) {
    // Tests that show nothing go to the reviewer and the person, who are told: starting over deleted a change that passed
    // every check (d3ed414e). A result the change altered is sent back, and blocks on the last attempt, as a failed check does;
    // so is a change whose agent removed those tests, after finish asked for them back.
    const retry = Boolean(recorded.broken ?? recorded.removed) && canRetry(state);
    await graphEvent(state.executionId, "GRAPH_RECORDED_TESTS_UNPROVEN", {
      attemptId: state.attemptId,
      attemptNumber: state.attemptNumber,
      files: recorded.proof.files,
      why: recorded.proof.why,
      retry,
    });
    if (retry || recorded.broken) {
      const lastFailure = recorded.broken ?? describeRemovedRecord(recorded.proof);
      await prisma.taskAttempt.update({
        where: { id: state.attemptId },
        data: { status: "FAILED", error: lastFailure, completedAt: new Date() },
      });
      return { lastFailure, verification: { ...verification, passed: false }, route: (retry ? "retry" : "blocked") as GraphRoute };
    }
  }

  const unproven = await unprovenFindingTests(
    state.executionId,
    toolchain,
    state.setupOutputs,
    execution.repository.executionPolicy as RepositoryPolicy | null,
    await testSecretsOf(execution.repository.id),
    reportProgress(state.executionId),
  );
  if (unproven.length) {
    const lastFailure = describeUnprovenFindings(unproven);
    const retry = canRetry(state);
    await graphEvent(state.executionId, "GRAPH_FINDING_TESTS_UNPROVEN", {
      attemptId: state.attemptId,
      attemptNumber: state.attemptNumber,
      findings: unproven.map(({ number, test, why }) => ({ number, test, why })),
      retry,
    });
    if (retry) {
      await prisma.taskAttempt.update({
        where: { id: state.attemptId },
        data: { status: "FAILED", error: lastFailure, completedAt: new Date() },
      });
      return { lastFailure, verification: { ...verification, passed: false }, route: "retry" as GraphRoute };
    }
    // Out of attempts: the person decides, told why, instead of reading a "fixed" no test shows (and a blocked round would strand its findings, row 80).
    for (const item of unproven)
      await prisma.executionFeedback.update({
        where: { id: item.feedbackId },
        data: { verdict: "NEEDS_DECISION", verdictNote: `Not shown by a test: "${item.test}" ${item.why}. The agent's answer was "fixed": ${item.note ?? ""}`, testCommand: null },
      });
  }
  if (execution.parentExecutionId) await contradictedAnswers(state.executionId);

  const tests = await proveTestChanges(
    state.executionId,
    toolchain,
    checks,
    state,
    execution.repository.executionPolicy as RepositoryPolicy | null,
    await testSecretsOf(execution.repository.id),
    reportProgress(state.executionId),
    Boolean(execution.parentExecutionId),
  );
  if (tests.rejected.length) {
    // Once, and with the change kept: starting over repeated the same edit in 6 of 9 runs, and dropped a working
    // change whose approved plan left no other edit (b7a971ec).
    const retry = canRetry(state) && !state.testChangesSentBack;
    await graphEvent(state.executionId, "GRAPH_TEST_CHANGE_UNPROVEN", {
      attemptId: state.attemptId,
      attemptNumber: state.attemptNumber,
      files: tests.rejected,
      retry,
    });
    if (retry) {
      const lastFailure = describeRejectedTestChanges(tests.rejected, tests.changed);
      await prisma.taskAttempt.update({
        where: { id: state.attemptId },
        data: { status: "FAILED", error: lastFailure, completedAt: new Date() },
      });
      return { lastFailure, verification: { ...verification, passed: false }, keepChanges: true, testChangesSentBack: true, route: "retry" as GraphRoute };
    }
    // Sent back before, or out of attempts: the reviewer and the person decide, told so. Blocking lost a correct change over one line that
    // did not need editing (x3 2026-12-13, python-db/02: Decimal("15") rewritten as Decimal("15.00")).
    tests.unproven.push(...tests.rejected);
  }

  const compared =
    state.dependencies?.old &&
    (await repeatComparisons(
      state.executionId,
      toolchain,
      state.dependencies.old,
      state.comparisons,
      state.setupOutputs,
      execution.repository.executionPolicy as RepositoryPolicy | null,
      await testSecretsOf(execution.repository.id),
      reportProgress(state.executionId),
    ));

  // Passing with no checks run means unverified, and the reviewer must see that.
  await graphEvent(state.executionId, "GRAPH_VERIFICATION_PASSED", {
    attemptId: state.attemptId,
    attemptNumber: state.attemptNumber,
    checksRun: verification.checksRun,
    unavailable: verification.results.filter((result) => result.unavailable).map((result) => result.script),
    failingBefore: verification.results.filter((result) => result.failingBefore).map((result) => result.script),
    unverified: verification.checksRun === 0,
    ...(recorded.proof ? { recordedTests: recorded.proof } : {}),
    ...(compared ? { comparisons: compared.map(({ command, same, gone }) => ({ command, same, gone })) } : {}),
  });
  return {
    verification: {
      ...verification,
      ...(tests.changed.length ? { changedTests: tests.changed, unprovenTests: tests.unproven } : {}),
      ...(recorded.proof ? { recordedTests: recorded.proof } : {}),
      ...(compared ? { comparisons: compared } : {}),
    },
    route: "review",
  };
};

const analyzeFailure = async (state: typeof ExecutionGraphState.State) => {
  // In tool-loop mode the analysis also sees what the attempt did, not only
  // how it ended.
  const prompt = renderExecutionPrompt("analyze", {
    ticket: state.ticket ?? "",
    internalPlan: state.internalPlan,
    lastFailure: state.attemptLog
      ? `${state.lastFailure}\n\nWhat the attempt did:\n${state.attemptLog}`
      : state.lastFailure,
    workspace: [state.keepChanges ? KEPT_CHANGES : RESET_CHANGES, ...(state.dependencies ? ["The dependency lines the approved plan lists stay written and installed for every attempt; the agent cannot change them or add others."] : [])].join(" "),
  });
  const raw = await askAgent(state, prompt);
  const parsed = parseJsonRecord(raw);
  const guidance = JSON.stringify(
    {
      summary: parsed.summary ?? "Previous attempt failed.",
      nextAttemptGuidance:
        parsed.nextAttemptGuidance ?? "Make a smaller targeted fix.",
      avoid: parsed.avoid ?? ["Do not modify unrelated files."],
    },
    null,
    2,
  );
  await graphEvent(state.executionId, "GRAPH_FAILURE_ANALYZED", {
    guidance,
    promptVersion: prompt.version,
  });
  return { lastFailure: guidance };
};

/**
 * The approved plan names only test files to edit, and the change touches only test files: the
 * plan said the code already does what the ticket asks (row 84, the BOM ticket). A round's plan is
 * the first change's (`firstChange`), so a round never qualifies here; `requestedTestsOnly` is its rule.
 */
export const plannedTestsOnly = (internalPlan: string, files: string[], isTest: (file: string) => boolean) => {
  const onlyTests = (list: string[]) => list.length > 0 && list.every(isTest);
  return onlyTests(filesOfPlan(internalPlan)) && onlyTests(files);
};

/**
 * A follow-up round that changes only test files and answers only people's requests: a review may ask
 * for nothing but test changes (row 128, dynamic-csv PR #67, rejected three times for changing no code).
 * A failed check or a bot's finding claims something is wrong, so a round with one never qualifies.
 */
export const requestedTestsOnly = (
  feedback: { source: string; fromBot: boolean; requestsChanges: boolean }[],
  files: string[],
  isTest: (file: string) => boolean,
) =>
  files.length > 0 &&
  files.every(isTest) &&
  feedback.some((item) => item.requestsChanges) &&
  feedback.every((item) => !item.fromBot && item.source !== "CI_CHECK");

/** The files the approved plan of a first change names; none for a round, whose plan is under `firstChange`. */
const filesOfPlan = (internalPlan: string): string[] => {
  try {
    const { filesToEdit } = JSON.parse(internalPlan) as { filesToEdit?: unknown };
    return Array.isArray(filesToEdit) && filesToEdit.every((file) => typeof file === "string") ? filesToEdit : [];
  } catch {
    return [];
  }
};

/**
 * What finish(done) accounts for: the approved plan's examples, then what the last review found untested. A round's
 * plan is under `firstChange`, so a round has only the cases its own review asked for.
 */
export const casesOf = (internalPlan: string, requestedTests: RequestedTest[] = []): Cases => {
  let examples: unknown;
  try {
    examples = (JSON.parse(internalPlan) as { expectedBehaviour?: unknown }).expectedBehaviour;
  } catch {
    // No plan, or not JSON: only the review's cases.
  }
  return {
    list: [
      ...(Array.isArray(examples) ? examples.filter((example): example is string => typeof example === "string" && example.trim() !== "").map((text) => ({ text })) : []),
      ...requestedTests.map((test) => ({ text: test.case, mustReach: test.mustReach })),
    ],
  };
};

/** What the agent is told when the kind of task asks for it; the tools enforce it. */
const BEHAVIOUR_FIRST = [
  'Asked for on this ticket. Before you change any code, write tests of results that must stay the same: the plan\'s "after the change still" examples, odd inputs included. Run them on the unchanged code and see them pass; until then edit_file refuses to change code. The old code decides what they expect: where it gives another result than the plan says, expect what the code gives, and say in your summary which plan example was wrong.',
  "Never record a result the ticket asks to change. Call the code through names and places that are still there after your change: when the ticket renames or moves something, test it through the code that uses it. If nothing that stays can show it, call skip_reproduction with that reason.",
  "They go where the project keeps the tests of that code, as for any test. Only when the approved plan lists lines of that file under testsToChange do they go in another test file.",
  "Run them with run_check when a check runs them. A run_command command that lists source files stops working once code moves to another file.",
  "They are run again on the old code and on your change, and must pass on both, so keep their file under the same name and leave their lines as they are. If one fails after your change, the change is wrong, not the test. Write tests of code that does not exist yet after these, once they have passed.",
].join(" ");

/** What the kind of task changes in the tools' gates. A plan that names no file (a round's, an API plan's) limits none. */
export const taskTypeGates = (taskType: string | undefined, internalPlan: string) => {
  const rules = taskTypeRules(taskType);
  const planned = rules.plannedFilesOnly ? filesOfPlan(internalPlan) : [];
  return {
    notRequiredFor: rules.failingTestFirst ? undefined : taskType,
    needsNewTest: rules.needsNewTest,
    plannedFiles: planned.length ? planned : undefined,
    // A round's plan is under `firstChange` and an API plan names no files: neither records.
    recordsBehaviour: rules.recordsBehaviour && filesOfPlan(internalPlan).length > 0,
  };
};

const taskTypeVariables = (taskType: string | undefined) => ({ taskType: taskType ?? "change", doneMeans: taskTypeRules(taskType).doneMeans });

const reviewWithTools = async (
  state: GraphState,
  input: Record<string, string>,
  files: string[],
): Promise<{ prompt: RenderedPrompt; review: ReviewVerdict }> => {
  if (!state.attemptId) throw new Error("Execution graph is missing attempt");
  const attemptId = state.attemptId;
  const execution = await prisma.execution.findUniqueOrThrow({
    where: { id: state.executionId },
    include: { repository: true },
  });
  const toolchain = requireToolchain(state);
  const isTest = (file: string) => isTestFile(toolchain, file);
  const ctx = {
    ...(await executionToolContext(state.executionId, execution.repository, toolchain)),
    requirements: { list: state.requirements, refusals: 0 },
    // Tests or docs work passed the planned-files rule in enforce_policy, so there is no source change to ask for.
    testsOnlyChange:
      (state.dependencies !== undefined && files.every(isTest)) ||
      plannedTestsOnly(state.internalPlan, files, isTest) ||
      (execution.parentExecutionId !== null && requestedTestsOnly(await roundFeedback(state.executionId), files, isTest)) ||
      taskTypeGates(state.taskType, state.internalPlan).plannedFiles !== undefined,
  };
  const prompt = renderExecutionPrompt("reviewer", input);
  const review = await runReviewer(ctx, prompt, {
    generate: (request) => askAgentWithTools(state, request, prompt.version),
    recorder: prismaToolCallRecorder(attemptId),
    maxTokens: readingAllowance(Math.max(0, state.maxTokens - (await executionTokensUsed(state))), REVIEW_LEAST_TOKENS),
    deadline: state.deadline,
    onStep: (step) =>
      graphEvent(state.executionId, "GRAPH_REVIEW_STEP", {
        attemptId,
        step: step.step,
        promptVersion: prompt.version,
        text: step.text.slice(0, MAX_EVENT_TEXT_CHARS),
        usage: step.usage,
        toolCalls: step.toolCalls.map(({ call, outcome: result }) => ({
          name: call.name,
          status: result.status,
          input: JSON.stringify(call.arguments).slice(0, MAX_EVENT_PREVIEW_CHARS),
          output: result.output.slice(0, MAX_EVENT_PREVIEW_CHARS),
        })),
      }),
  });
  return { prompt, review };
};

/**
 * What verification ran on this change, for the reviewer: a test is evidence only if one of these ran it. The project's
 * checks come with their command: from "test: passed" alone the reviewer took the agent's one test for all that ran, and
 * rejected changes whose every test had passed (37db9800, 39a296b6).
 */
export const describeChecksRun = (verification: unknown, checks: Record<string, string[]> = {}) => {
  const { results } = (verification ?? {}) as { results?: Array<{ script: string; passed: boolean; unavailable?: true; failingBefore?: true }> };
  const ran = (results ?? []).filter((result) => !result.unavailable);
  if (!ran.length) return "No checks ran: nothing about this change was tested.";
  const recorded = describeRecordedTests(verification);
  return [
    ...ran
      .map((result) => `- ${result.script}${checks[result.script] ? ` (${commandText(checks[result.script]).slice(0, 200)})` : ""}: ${result.passed ? "passed" : result.failingBefore ? "failed, as it already did on the unmodified code" : "failed"}`),
    ...(recorded ? [recorded] : []),
  ].join("\n");
};

/** The gap as the reviewer reads it: a claim to check, and no reason to pass anything else. */
export const describeUnmetForReviewer = (unmet: string[]) =>
  unmet.length
    ? `\nThe agent says this change does not fully meet the ticket (its claim, not proof):\n${unmet.map((gap) => `- ${gap}`).join("\n")}\nA person decides whether to accept that. Judge the change as always, and when a gap could be met or is described wrongly, say so as an issue.`
    : "";

const comparisonsOf = (verification: unknown) => (verification as { comparisons?: ComparisonResult[] } | undefined)?.comparisons ?? [];

const reviewDiff = async (state: typeof ExecutionGraphState.State) => {
  if (!state.attemptId) throw new Error("Execution graph is missing attempt");

  const diff = await gitDiff(state.executionId);
  const files = await changedFiles(state.executionId);
  // Without a change by the agent there is nothing of its own to judge; the approved lines were checked when they were installed.
  const deterministicReview =
    state.dependencies && !diff.trim() ? { passed: true, issues: [] } : reviewDiffSafety(diff, files, await secretValuesOfExecution(state.executionId));
  if (!deterministicReview.passed) {
    const feedback = deterministicReview.issues.join("\n");
    await prisma.taskAttempt.update({
      where: { id: state.attemptId },
      data: { status: "FAILED", error: feedback, completedAt: new Date() },
    });
    await graphEvent(state.executionId, "GRAPH_DIFF_REVIEW_FAILED", {
      attemptId: state.attemptId,
      issues: deterministicReview.issues,
    });
    return {
      lastFailure: feedback,
      route: canRetry(state) ? "retry" : "blocked",
    };
  }

  const reviewInput = {
    ticket: state.ticket ?? "",
    internalPlan: state.internalPlan,
    changedFiles: files.join("\n"),
    diff: diff.slice(0, 80_000),
    reproduction: state.reproduction,
  };
  let prompt: RenderedPrompt;
  let review: ReviewVerdict;
  if (state.agentMode === "tool_loop") {
    ({ prompt, review } = await reviewWithTools(state, {
      ...reviewInput,
      ...taskTypeVariables(state.taskType),
      verification: [describeChecksRun(state.verification, state.toolchain?.checks), ...[describeUnprovenTestsForReviewer(state.verification)].filter(Boolean), ...(state.dependencies ? [describeForReviewer(state.dependencies)] : []), ...(state.dependencies?.old ? [describeComparisonsForReviewer(comparisonsOf(state.verification), state.comparisons?.notNeeded)] : [])].join("\n"),
      instructions: state.repoContext?.instructions ?? "None are configured for this repository.",
    }, files));
  } else {
    prompt = renderExecutionPrompt("review", reviewInput);
    const parsed = parseJsonRecord(await askAgent(state, prompt));
    review = {
      approved: parsed.approved === true,
      issues: Array.isArray(parsed.issues)
        ? parsed.issues.map(String)
        : ["Diff reviewer did not approve the change."],
      summary: String(parsed.summary ?? "Diff reviewer approved the change."),
    };
  }
  // Another attempt would drop the change and meet the same limit: the person decides, with the reviewer's objections beside it.
  const outcome = reviewOutcome(review, canRetry(state) && !state.unmet.length, state.testsSentBack);
  if (!review.approved) {
    const issues = review.issues.length ? review.issues : [review.summary];
    if (outcome.route === "retry")
      await prisma.taskAttempt.update({
        where: { id: state.attemptId },
        data: { status: "FAILED", error: outcome.lastFailure, completedAt: new Date() },
      });
    await graphEvent(state.executionId, "GRAPH_DIFF_REVIEW_FAILED", {
      attemptId: state.attemptId,
      issues,
      suggestions: review.suggestions ?? [],
      checks: review.checks,
      promptVersion: prompt.version,
      handedToApprover: outcome.route === "artifact",
    });
    if (outcome.route === "retry")
      return {
        ...outcome,
        testsSentBack: state.testsSentBack || outcome.keepChanges,
        checked: {
          change: await saveChange(state.executionId),
          attemptId: state.attemptId,
          attemptNumber: state.attemptNumber,
          verification: state.verification,
          comparisons: state.comparisons,
          reviewObjections: issues,
          reviewSuggestions: review.suggestions ?? [],
        },
      };
    return outcome;
  }

  await graphEvent(state.executionId, "GRAPH_DIFF_REVIEW_PASSED", {
    attemptId: state.attemptId,
    summary: review.summary,
    suggestions: review.suggestions ?? [],
    checks: review.checks,
    promptVersion: prompt.version,
  });
  return outcome;
};

const blockExecution = async (state: typeof ExecutionGraphState.State) => {
  if (state.attemptNumber > 0 && state.unchangedFinishes === state.attemptNumber) {
    const round = await prisma.execution.findUniqueOrThrow({ where: { id: state.executionId }, select: { parentExecutionId: true } });
    if (round.parentExecutionId) return answerFindings(state, state.unchangedSummary);
  }
  await prisma.execution.updateMany({
    where: { id: state.executionId, status: { not: "CANCELED" } },
    data: {
      status: "BLOCKED",
      lastError: state.gaveUp ? `${LOOP_FAILURES.blocked}: ${state.unmet.join("\n")}\n\nIts change was not kept, because it did not pass:\n${state.lastFailure}` : state.lastFailure,
      completedAt: new Date(),
    },
  });
  await graphEvent(state.executionId, "GRAPH_BLOCKED", {
    attempts: state.attemptNumber,
  });
  return {};
};

/**
 * A follow-up round that answered every review-bot finding and changed
 * nothing: it ends COMPLETED with its answers posted, no diff to approve
 * (roadmap Phase 7, step 10). With `unchangedSummary`, a round whose every
 * attempt changed nothing ends the same way, with that answer posted (row 106).
 */
const answerFindings = async (state: typeof ExecutionGraphState.State, unchangedSummary = "") => {
  const round = await prisma.execution.findUniqueOrThrow({
    where: { id: state.executionId },
    include: { workItem: true, repository: true, parentExecution: { include: { artifacts: { where: { type: "PULL_REQUEST" }, orderBy: { createdAt: "asc" }, take: 1 } } } },
  });
  const { count } = await prisma.execution.updateMany({
    where: { id: state.executionId, status: { not: "CANCELED" } },
    data: { status: "COMPLETED", branchName: round.parentExecution?.branchName ?? null, completedAt: new Date() },
  });
  if (!count) return {};
  await graphEvent(state.executionId, unchangedSummary ? "GRAPH_FEEDBACK_ANSWERED" : "GRAPH_FINDINGS_ANSWERED", { attempts: state.attemptNumber });
  const found = (round.parentExecution?.artifacts[0]?.metadata as { number?: unknown } | null)?.number;
  const number = typeof found === "number" ? found : undefined;
  const sourceControl = number === undefined ? undefined : await sourceControlFor(round.repository);
  if (unchangedSummary) await answerUnchangedRound(round, sourceControl, number, unchangedSummary);
  if (sourceControl && number !== undefined)
    await replyToFindings(round, sourceControl, number, false).catch((error) =>
      console.error(`Answers to findings failed for ${state.executionId}: ${describeError(error)}`),
    );
  return {};
};

const createDiffArtifact = async (state: typeof ExecutionGraphState.State) => {
  if (!state.attemptId || !state.verification) {
    throw new Error("Execution graph is missing successful attempt evidence");
  }

  // Published on the run's own commit, so with the approved dependency lines that the agent's diff leaves out.
  const diff = await gitDiff(state.executionId, state.dependencies && state.baseSha);
  if (!diff.trim()) throw new Error("Agent produced no repository changes");

  await fs.mkdir(config.artifactRoot, { recursive: true });
  const artifactPath = path.resolve(
    config.artifactRoot,
    `${state.executionId}.diff`,
  );
  await fs.writeFile(artifactPath, diff, "utf8");
  const sha256 = hashSnapshot(diff);
  // Tests as they are after the change, so a test the agent added counts.
  const changed = await changes(state.executionId);
  const deleted = new Set(changed.filter((change) => change.status === "D").map((change) => change.file));
  const present = changed.filter((change) => !deleted.has(change.file)).map((change) => change.file);
  const { plan } = await prisma.planTask.findUniqueOrThrow({ where: { id: state.planTaskId }, include: { plan: { include: { tasks: true, execution: { select: { parentExecutionId: true, repository: { select: { executionPolicy: true } } } } } } } });
  // What the plan said no test reaches, unless this change's own tests were shown on it. A round's plan is the first change's: the PR's tests came after it.
  const recorded = (state.verification as { recordedTests?: { proven: boolean } }).recordedTests?.proven;
  const coverage = testCoverage(
    requireToolchain(state),
    [...new Set([...(await trackedFiles(state.executionId)), ...present])].filter((file) => !deleted.has(file)),
    recorded || plan.execution.parentExecutionId ? [] : untestedFiles(storedPlan(plan)).filter((file) => present.includes(file)),
  );
  // A lockfile names every package's licence; only what the agent wrote is looked at.
  const legal = addedLegalLines(state.dependencies ? await gitDiff(state.executionId) : diff);
  const unseen = new Set(await linesNotInBase(state.executionId, [...new Set(legal.map((line) => line.text))]));
  const approverNotes = [
    ...(state.dependencies ? describeDependenciesForApprover(state.dependencies, comparisonsOf(state.verification), state.comparisons?.notNeeded) : []),
    ...describeForApprover(
      legal.filter((line) => unseen.has(line.text)),
      dependencyFilesUnknown(plan.execution.repository.executionPolicy as RepositoryPolicy | null, requireToolchain(state)),
    ),
  ];

  await prisma.$transaction([
    prisma.taskAttempt.update({
      where: { id: state.attemptId },
      data: { status: "COMPLETED", completedAt: new Date() },
    }),
    prisma.artifact.create({
      data: {
        executionId: state.executionId,
        attemptId: state.attemptId,
        type: "DIFF",
        name: "changes.diff",
        storagePath: artifactPath,
        sha256,
        metadata: {
          ...state.verification,
          ...(state.unmet.length ? { unmet: state.unmet } : {}),
          testCoverage: coverage,
          ...(approverNotes.length ? { approverNotes } : {}),
          ...(state.environmentProposal ? { environmentProposal: state.environmentProposal } : {}),
          ...(state.reviewSuggestions.length ? { reviewSuggestions: state.reviewSuggestions } : {}),
          ...(state.reviewObjections.length ? { reviewObjections: state.reviewObjections } : {}),
          ...(state.unfinished ? { unfinished: state.unfinished } : {}),
        } as unknown as Prisma.InputJsonObject,
      },
    }),
    prisma.approval.create({
      data: {
        executionId: state.executionId,
        type: "PUBLISH",
        snapshotHash: sha256,
      },
    }),
    prisma.execution.updateMany({
      where: { id: state.executionId, status: { not: "CANCELED" } },
      data: { status: "AWAITING_PUBLISH_APPROVAL" },
    }),
  ]);
  await graphEvent(state.executionId, "GRAPH_DIFF_ARTIFACT_CREATED", {
    attemptId: state.attemptId,
    sha256,
    ...(state.unfinished ? { unfinished: state.unfinished } : {}),
    ...(state.unmet.length ? { unmet: state.unmet } : {}),
    ...(approverNotes.length ? { approverNotes } : {}),
  });
  return {};
};

const routeAfterVerification = (state: typeof ExecutionGraphState.State) => {
  if (!state.route) throw new Error("Execution graph route was not set");
  return state.route;
};

/** The node that makes the change: one model call, or the agent loop. */
const implementNode = (state: GraphState) =>
  state.agentMode === "tool_loop" ? "agent_loop" : "implement_change";

const routeAfterFailure = (state: GraphState) =>
  canRetry(state) ? implementNode(state) : "blocked";

const checkpointer = new DurableCheckpointSaver(prismaCheckpointStore);

const stopIfCanceled = async (executionId: string) => {
  if (await isCanceled(executionId)) throw new ExecutionCanceledError(executionId);
};
/** A canceled execution stops at its next step instead of spending on with nobody waiting for it. */
const stoppable =
  <R>(node: (state: typeof ExecutionGraphState.State) => Promise<R>) =>
  async (state: typeof ExecutionGraphState.State) => {
    await stopIfCanceled(state.executionId);
    return node(state);
  };

const graph = new StateGraph(ExecutionGraphState)
  .addNode("load_context", stoppable(loadExecutionContext))
  .addNode("inspect_repo", stoppable(inspectRepository))
  .addNode("implement_change", stoppable(implementChange))
  .addNode("agent_loop", stoppable(agentLoop))
  .addNode("enforce_policy", stoppable(enforceRepositoryPolicy))
  .addNode("verify_change", stoppable(verifyChange))
  .addNode("analyze_failure", stoppable(analyzeFailure))
  .addNode("review_diff", stoppable(reviewDiff))
  .addNode("block_execution", stoppable(blockExecution))
  .addNode("create_diff_artifact", stoppable(createDiffArtifact))
  .addNode("answer_findings", stoppable(answerFindings))
  .addEdge(START, "load_context")
  .addConditionalEdges("load_context", (state: GraphState) => (state.route === "blocked" ? "blocked" : "inspect"), {
    inspect: "inspect_repo",
    blocked: "block_execution",
  })
  .addConditionalEdges("inspect_repo", implementNode, {
    implement_change: "implement_change",
    agent_loop: "agent_loop",
  })
  .addConditionalEdges("implement_change", routeAfterVerification, {
    implemented: "enforce_policy",
    retry: "implement_change",
    blocked: "block_execution",
  })
  .addConditionalEdges("agent_loop", routeAfterVerification, {
    implemented: "enforce_policy",
    retry: "analyze_failure",
    blocked: "block_execution",
    answered: "answer_findings",
    artifact: "create_diff_artifact",
  })
  .addConditionalEdges("enforce_policy", routeAfterVerification, {
    verify: "verify_change",
    retry: "analyze_failure",
    blocked: "block_execution",
  })
  .addConditionalEdges("verify_change", routeAfterVerification, {
    retry: "analyze_failure",
    blocked: "block_execution",
    review: "review_diff",
  })
  .addConditionalEdges("review_diff", routeAfterVerification, {
    retry: "analyze_failure",
    blocked: "block_execution",
    artifact: "create_diff_artifact",
  })
  .addConditionalEdges("analyze_failure", routeAfterFailure, {
    implement_change: "implement_change",
    agent_loop: "agent_loop",
    blocked: "block_execution",
  })
  .addEdge("block_execution", END)
  .addEdge("create_diff_artifact", END)
  .addEdge("answer_findings", END)
  .compile({ checkpointer });

const workspaceExists = async (executionId: string) =>
  fs.access(path.join(workspacePath(executionId), ".git")).then(
    () => true,
    () => false,
  );

/**
 * Runs an execution's graph, or resumes it. Each finished step is saved, so
 * a run that failed (and is redelivered) or whose worker died continues from
 * the step that did not finish, with the workspace as that step left it,
 * instead of cloning, setting up, planning and repeating attempts again.
 * Without a saved step or the workspace (another machine), it starts over.
 */
export const runExecutionGraph = async (executionId: string) => {
  const thread = { configurable: { thread_id: executionId } };
  // Another worker may have advanced the stored copy since this one ran it.
  checkpointer.evict(executionId);
  const saved = await graph.getState(thread);
  const resume = saved.next.length > 0 && (await workspaceExists(executionId));
  if (resume) {
    await restoreSetAside(executionId);
    await graphEvent(executionId, "GRAPH_RESUMED", { next: saved.next });
  } else {
    await checkpointer.deleteThread(executionId);
    // A clone left by a run that cannot be resumed is set up afresh.
    await removeWorkspace(executionId);
  }
  await graph.invoke(resume ? null : { executionId }, thread);
  // Finished (artifact or blocked): the approved diff is stored under
  // ARTIFACT_ROOT and publishing uses a fresh clone. On failure both are
  // kept for the retry; discardExecutionRun removes them once none is left.
  await discardExecutionRun(executionId);
};

/** Removes what a run keeps for resuming: its saved steps and its workspace. */
export const discardExecutionRun = async (executionId: string) => {
  await checkpointer.deleteThread(executionId);
  if (!config.keepWorkspaces) await removeWorkspace(executionId);
};
