import { Approval, Plan, PlanTask } from "@prisma/client";
import { config } from "../../config";
import prisma from "../../db";
import { sourceControlFor } from "../../integrations/sourceControl";
import { renderExecutionPrompt } from "../../prompts";
import { NonRetryableError } from "../../utils/safeError";
import { submitPlan, ticketOf } from "../executionService";
import { PlanDecision, describeDecision, earlierAnswers, readDecisions } from "../planDecisions";
import { FileTests, ToolContext } from "../sandbox/tools";
import { TaskType, isTaskType, taskTypeForPlanner } from "../taskTypes";
import {
  PlanVerification,
  TestCoverage,
  describeEnvironment,
  fsRepoFiles,
  isTestFile,
  planVerification,
  resolveToolchain,
  selectChecks,
  testCoverage,
} from "../toolchain";
import { cloneWorkspace, removeWorkspace, trackedFiles, workspacePath } from "../workspaceService";
import { agentForRun } from "../../utils/agentConfig";
import { CallContext, askAgent, askAgentWithTools, executionTokensUsed, graphEvent, parseJsonRecord, resolveAgentCalls } from "./agentCalls";
import { readingAllowance } from "./agentLoop";
import { PLAN_LEAST_TOKENS, PlanNotWrittenError, runPlanner } from "./planner";
import { collectRepoContext, instructionsOf } from "./repoContext";
import { dependenciesForPlanner } from "./dependencies";
import { DependencyChange, RepositoryPolicy, TestLineChange, dependencyChangesOf, installCommand, lockedPaths, opensToPlan, testChangesOf } from "./repoPolicy";

/** The agent's plan as the person approves it and the run follows it. */
export interface AgentPlan {
  summary: string;
  /** Concrete "given ..., the result is ..." examples: how the person checks the reading. */
  expectedBehaviour: string[];
  /** Notes the person reads but need not answer: other readings of the ticket, what the plan leaves out. */
  questions: string[];
  /** What only the person can settle; the plan is not approved while one is open. */
  decisions: PlanDecision[];
  /** What the person settled on earlier versions of this plan, which their approval no longer carries. */
  answered: string[];
  filesToEdit: string[];
  risk: string;
  testStrategy: string[];
  /** What the ticket itself asks for, in its words; the plan and the review answer each (limitation 64). */
  requirements: string[];
  /** Existing test lines the change makes wrong; approving the plan lets the run change these and no others (limitation 31). */
  testsToChange: TestLineChange[];
  /** Lines of the dependency files to change; approving the plan has them written and installed before the agent starts (limitation 52). */
  dependencyChanges: DependencyChange[];
  /** Which existing tests reach each file the plan changes, as the planner found; the person corrects it (row 127). */
  testedBy: FileTests[];
  /**
   * The kind of task the planner proposes, approved with the plan; null when a label set it
   * (Execution.taskType, which wins) or the planner was not sure. Kept here and not copied to the
   * execution, so a new plan or a retry never takes an old guess for a label.
   */
  taskType: TaskType | null;
  taskTypeReason: string;
}

const MAX_TYPE_REASON_CHARS = 300;

const strings = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim())
    : [];

const ANSWERS: ReadonlyArray<FileTests["answer"]> = ["tests", "no test", "nothing to test", "not said"];
const testedByOf = (value: unknown): FileTests[] =>
  Array.isArray(value)
    ? value.flatMap((entry: Partial<FileTests> | null) =>
        typeof entry?.file === "string" && ANSWERS.includes(entry.answer as FileTests["answer"])
          ? [{ file: entry.file, answer: entry.answer as FileTests["answer"], tests: strings(entry.tests) }]
          : [],
      )
    : [];

/** The files of a plan whose code no existing test reaches. */
export const untestedFiles = (plan: Pick<AgentPlan, "testedBy">) => plan.testedBy.filter((entry) => entry.answer === "no test").map((entry) => entry.file);

const proposedType = (value: { taskType?: unknown; taskTypeReason?: unknown } | null | undefined): Pick<AgentPlan, "taskType" | "taskTypeReason"> =>
  isTaskType(value?.taskType)
    ? {
        taskType: value.taskType,
        // One line, as it is posted on the ticket and the pull request.
        taskTypeReason: typeof value.taskTypeReason === "string" ? value.taskTypeReason.replace(/\s+/g, " ").trim().slice(0, MAX_TYPE_REASON_CHARS) : "",
      }
    : { taskType: null, taskTypeReason: "" };

/** The plan from the model's reply; missing parts stay empty rather than invented. */
export const planFromReply = (parsed: Record<string, unknown>, title: string): AgentPlan => ({
  summary: typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim() : `Investigate and change: ${title}`,
  expectedBehaviour: strings(parsed.expectedBehaviour),
  questions: strings(parsed.questions),
  decisions: readDecisions(parsed.decisions).decisions,
  answered: [],
  filesToEdit: strings(parsed.filesToEdit),
  risk: typeof parsed.risk === "string" && ["low", "medium", "high"].includes(parsed.risk) ? parsed.risk : "unknown",
  testStrategy: strings(parsed.testStrategy),
  requirements: [],
  testsToChange: testChangesOf(parsed.testsToChange),
  dependencyChanges: dependencyChangesOf(parsed.dependencyChanges),
  testedBy: testedByOf(parsed.testedBy),
  ...proposedType(parsed),
});

/** A plan a person can approve shows at least one example of the behaviour it promises. */
export const requireExamples = (plan: AgentPlan) => {
  if (!plan.expectedBehaviour.length) throw new PlanNotWrittenError("Could not write a plan: the agent's plan had no examples of the expected behaviour");
  return plan;
};

/** A stored plan as the agent wrote it, or, for one submitted through the API, its summary and criteria. */
export const storedPlan = (plan: Plan & { tasks: PlanTask[] }): AgentPlan => {
  const written = plan.tasks[0]?.expectedOutput as Partial<AgentPlan> | null;
  return {
    summary: plan.summary,
    expectedBehaviour: strings(written?.expectedBehaviour ?? plan.acceptanceCriteria),
    questions: strings(written?.questions),
    decisions: readDecisions(written?.decisions).decisions,
    answered: strings(written?.answered),
    filesToEdit: strings(written?.filesToEdit),
    risk: written?.risk ?? "unknown",
    testStrategy: strings(written?.testStrategy),
    requirements: strings(written?.requirements),
    testsToChange: testChangesOf(written?.testsToChange),
    dependencyChanges: dependencyChangesOf(written?.dependencyChanges),
    testedBy: testedByOf(written?.testedBy),
    ...proposedType(written),
  };
};

/** The ticket's stated requirements as the plan prompt shows them. */
export const numberedRequirements = (requirements: string[]) =>
  requirements.map((requirement, index) => `${index + 1}. ${requirement}`).join("\n") || "None: the ticket states no requirement of its own.";

/** Earlier plans of the execution with the feedback each got, for the next revision. */
export const describeRevisions = (plans: Array<Plan & { tasks: PlanTask[] }>, approvals: Approval[]) =>
  plans
    .map((plan, index) => {
      const decision = approvals.find((approval) => approval.snapshotHash === plan.snapshotHash);
      const { summary, expectedBehaviour, taskType, decisions } = storedPlan(plan);
      // A change made from this plan and rejected with feedback (row 79): asked for before the next plan.
      const next = plans[index + 1];
      const changes = approvals.filter(
        (approval) =>
          approval.type === "PUBLISH" && approval.status === "REJECTED" && approval.comment &&
          approval.requestedAt >= plan.createdAt && (!next || approval.requestedAt < next.createdAt),
      );
      return [
        `Plan version ${plan.version}: ${summary}`,
        ...(taskType ? [`Kind of task proposed: ${taskType}`] : []),
        ...expectedBehaviour.map((example) => `- ${example}`),
        ...(decisions.length ? ["Decisions it asked for:", ...decisions.map(describeDecision)] : []),
        `Feedback from ${decision?.actor ?? "the person"}: ${decision?.comment ?? "none"}`,
        ...changes.map((change) => `The change made from this plan was rejected by ${change.actor ?? "the person"}: ${change.comment}`),
      ].join("\n");
    })
    .join("\n\n") || "None: this is the first plan.";

export const triageDecision = (parsed: Record<string, unknown>) => ({
  decision: parsed.decision === "decline" ? ("decline" as const) : ("proceed" as const),
  reason: String(parsed.reason ?? "No reason given."),
});

const positive = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;

export type PlanningOutcome =
  | { status: "submitted"; plan: AgentPlan; version: number; verification: PlanVerification; coverage: TestCoverage; /** The last plan's, for a revision. */ earlierTaskType?: TaskType | null }
  | { status: "declined"; reason: string };

/**
 * The plan step. Reads the ticket and the repository at a pinned commit (no
 * setup or Docker yet) and submits the agent's own plan for a person to
 * approve; the run later clones the same commit and follows that plan. The
 * first version is triaged first, so a ticket the agent cannot do stops
 * before anyone is asked; a revision gets the earlier plans and feedback.
 */
export const planExecution = async (executionId: string): Promise<PlanningOutcome> => {
  const execution = await prisma.execution.findUniqueOrThrow({
    where: { id: executionId },
    include: {
      repository: true,
      workItem: true,
      project: { include: { agents: true } },
      plans: { include: { tasks: true }, orderBy: { version: "asc" } },
      // Publish rejections too: a first change rejected with feedback comes back here (row 79).
      approvals: { where: { OR: [{ type: "PLAN" }, { type: "PUBLISH", status: "REJECTED" }] } },
    },
  });
  const projectAgent = execution.project.agents[0];
  if (!projectAgent) throw new NonRetryableError("Project has no implementation agent");
  const agent = agentForRun(projectAgent, execution.models);
  const { repository } = execution;
  // The text this execution started from, not the card's current one (row 97).
  const workItem = ticketOf(execution);

  // Pinned on the first plan, so every revision and the run see the same code.
  const sourceControl = await sourceControlFor(repository);
  const baseSha = execution.baseSha ?? (await sourceControl.branchHead(repository.defaultBranch));
  if (!execution.baseSha) await prisma.execution.update({ where: { id: executionId }, data: { baseSha } });

  await removeWorkspace(executionId);
  await cloneWorkspace(executionId, sourceControl.gitRemote(), baseSha, await sourceControl.gitToken());
  try {
    const root = workspacePath(executionId);
    const { toolchain } = resolveToolchain(fsRepoFiles(root), repository.verificationConfig);
    const ticket = `${workItem.title}\n${workItem.description ?? ""}`;
    const repoContext = await collectRepoContext(root, ticket, toolchain, instructionsOf(repository));
    const checks = selectChecks(toolchain, repository.verificationConfig).run;
    const environment = describeEnvironment(toolchain, checks, config.executionAgentMode === "tool_loop");
    const verification = planVerification(toolchain, repository.verificationConfig, config.executionDiscoveryMaxAttempts);
    const calls = resolveAgentCalls(agent);
    const ctx: CallContext = {
      executionId,
      ...calls,
      // A model or effort configured for the plan covers both ways of writing it.
      callModels: { ...calls.callModels, planner: calls.callModels.planner ?? calls.callModels.plan },
      reasoningEffort: { ...calls.reasoningEffort, planner: calls.reasoningEffort.planner ?? calls.reasoningEffort.plan },
      maxTokens: positive((execution.budget as { maxTokens?: number } | null)?.maxTokens, 200_000),
    };

    if (!execution.plans.length) {
      const prompt = renderExecutionPrompt("triage", { ticket, environment, repoContext: repoContext.summary });
      const { decision, reason } = triageDecision(parseJsonRecord(await askAgent(ctx, prompt)));
      await graphEvent(executionId, "GRAPH_TICKET_TRIAGED", { decision, reason, promptVersion: prompt.version });
      if (decision === "decline") return { status: "declined", reason };
    }

    const revisions = describeRevisions(execution.plans, execution.approvals);
    // With tools the planner reads the code itself; without, it gets a sample of it (each file cut short).
    const withTools = config.executionAgentMode === "tool_loop";
    // Listed once per execution: a revision has the same ticket, and an edited ticket is a new execution.
    const latest = execution.plans.at(-1);
    const requirements = !withTools ? [] : latest ? storedPlan(latest).requirements : await listRequirements(ctx, ticket);
    const prompt = withTools
      ? renderExecutionPrompt("planner", {
          ticket,
          taskType: taskTypeForPlanner(execution.taskType),
          environment,
          dependencies: dependenciesForPlanner(repository.executionPolicy as RepositoryPolicy | null, toolchain),
          repoOverview: repoContext.overview,
          revisions,
          instructions: repoContext.instructions,
          requirements: numberedRequirements(requirements),
        })
      : renderExecutionPrompt("plan", { ticket, environment, repoContext: repoContext.summary, revisions });
    const policy = repository.executionPolicy as RepositoryPolicy | null;
    const noSandbox = async (): Promise<never> => {
      throw new Error("The plan step runs nothing");
    };
    const tools: ToolContext = {
      root,
      // Nothing is edited here; submit_plan reads this so a protected file is never offered as a test to change.
      protectedPaths: lockedPaths(policy, toolchain),
      dependencyFile: (file) => installCommand(toolchain) !== null && opensToPlan(file, policy, toolchain),
      checkScripts: [],
      runCheck: noSandbox,
      runCommand: noSandbox,
      isTestFile: (file) => isTestFile(toolchain, file),
      isBaseFile: () => true,
      reproduction: { shown: false, newTest: false },
      limits: { maxOutputChars: policy?.maxToolOutputChars, maxReadLines: policy?.maxReadLines, maxTestChangeLines: policy?.maxTestChangeLines },
      requirements: { list: requirements, refusals: 0 },
    };
    const reply = withTools
      ? (await runPlanner(tools, prompt, {
          generate: (request) => askAgentWithTools(ctx, request, prompt.version),
          maxTokens: readingAllowance(Math.max(0, ctx.maxTokens - (await executionTokensUsed(ctx))), PLAN_LEAST_TOKENS),
          deadline: Date.now() + config.executionMaxDurationSeconds * 1000,
          onStep: (step) =>
            graphEvent(executionId, "PLAN_STEP", {
              step: step.step,
              promptVersion: prompt.version,
              usage: step.usage,
              toolCalls: step.toolCalls.map(({ call, outcome }) => ({
                name: call.name,
                status: outcome.status,
                input: JSON.stringify(call.arguments).slice(0, 300),
              })),
            }),
        }))
      : parseJsonRecord(await askAgent(ctx, prompt));
    const answered = earlierAnswers(
      execution.approvals
        .filter((approval) => approval.type === "PLAN")
        .sort((a, b) => a.requestedAt.getTime() - b.requestedAt.getTime())
        .map((approval) => approval.comment),
    );
    const written = { ...requireExamples(planFromReply(reply, workItem.title)), requirements, answered };
    // A label wins over whatever the planner proposed.
    const plan = execution.taskType ? { ...written, ...proposedType(null) } : written;
    const coverage = testCoverage(toolchain, await trackedFiles(executionId), untestedFiles(plan));
    const submitted = await submitPlan(executionId, {
      summary: plan.summary,
      acceptanceCriteria: plan.expectedBehaviour.length ? plan.expectedBehaviour : [workItem.description || workItem.title],
      tasks: [
        {
          key: "implement",
          title: workItem.title,
          description: ticket,
          expectedOutput: plan,
        },
      ],
    });
    await graphEvent(executionId, "PLAN_WRITTEN", {
      version: submitted.version,
      promptVersion: prompt.version,
      taskType: execution.taskType ?? plan.taskType,
      taskTypeFrom: execution.taskType ? "label" : plan.taskType ? "plan" : null,
      verification,
      checks: checks.map((check) => check.name),
      coverage,
    });
    return { status: "submitted", plan, version: submitted.version, verification, coverage, earlierTaskType: latest && storedPlan(latest).taskType };
  } finally {
    // The run clones the pinned commit again; nothing waits on disk for a person.
    await removeWorkspace(executionId);
  }
};

/** All of them: a cut at 20 dropped 10 of 4bb66909's 30, and neither the planner, the reviewer nor the person was told. */
export const requirementsFromReply = (reply: string) => strings(parseJsonRecord(reply).requirements);

/** A separate call, so the list comes from the ticket alone and not from a plan already written. */
const listRequirements = async (ctx: CallContext, ticket: string) => {
  const prompt = renderExecutionPrompt("requirements", { ticket });
  const requirements = requirementsFromReply(await askAgent(ctx, prompt));
  await graphEvent(ctx.executionId, "PLAN_REQUIREMENTS_LISTED", { requirements, promptVersion: prompt.version });
  return requirements;
};

/** The approved plan as the run's agent, analysis and reviewer read it, with the approver's note. */
export const describeApprovedPlan = (plan: Plan & { tasks: PlanTask[] }, approval: Approval | undefined, followUpRound = false) => {
  // The questions were for the person; their answers are the approver's note and what was answered before.
  const { answered, summary, expectedBehaviour, filesToEdit, risk, testStrategy, requirements, testsToChange, dependencyChanges } = storedPlan(plan);
  const described = {
    summary,
    expectedBehaviour,
    filesToEdit,
    risk,
    testStrategy,
    ...(testsToChange.length ? { testsToChange } : {}),
    ...(dependencyChanges.length ? { dependencyChanges } : {}),
    ...(requirements.length ? { requirements: requirements.map((requirement, index) => `${index + 1}. ${requirement}`) } : {}),
    ...(answered.length ? { answersToEarlierQuestions: answered } : {}),
    ...(approval?.comment ? { approverNote: approval.comment } : {}),
  };
  // A round's plan is the first change's, already on the PR: kept out of the top level so its
  // examples are not this round's target (7 of 7 rejections on dynamic-csv PRs #20, #23, #27).
  return JSON.stringify(followUpRound ? { firstChange: described } : described, null, 2);
};
