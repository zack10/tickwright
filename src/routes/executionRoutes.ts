import { Router } from 'express';
import { IntegrationType } from '@prisma/client';
import { z } from 'zod';
import { approve, cancel, retry, createIntegration, createPlan, createRepository, getExecution, updateRepository, approveEnvironment, getDiff, getToolCalls, getWorkItem,listExecutions, listIntegrations, listRepositories, listTickets, getSetupStatus, getSetupModel, listSetupModels, saveSetupModel, saveSetupProject, addSetupProject, removeSetupProject, getSetupGithub, saveSetupGithubApp, connectSetupRepository, getSetupTickets, listSetupTicketFields, saveSetupTickets, checkSetupTickets, removeSetupTickets, editSetupTickets, getSetupRepositories, listSetupRepositoryPeople, saveSetupReviewers, moveSetupRepository, saveSetupLimits, listWorkItems, startExecution, syncIntegration, updateIntegration } from '../controllers/executionController';
import { validate } from '../middleware/validate';
import { TOOL_OUTPUT_CEILINGS } from '../services/sandbox/tools';
import { verificationConfigSchema } from '../services/toolchain';
import { RUN_LIMITS, RunLimit } from '../services/repositoryView';
import { taskTypeLabelsSchema, typedLabelsSchema } from '../services/taskTypes';

// Setup secrets (for the setup command, e.g. a private registry token) and test secrets (for the checks): environment variables.
const secretsSchema = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().min(1).max(4000))
  .refine((secrets) => Object.keys(secrets).length <= 20, 'at most 20 secrets');
// A model per step of a run; null is the project's.
const providerName = z.string().min(1).max(64);
const modelName = z.string().min(1).max(200);
const stepModel = z.object({ provider: providerName, model: modelName }).strict().nullable().optional();
const stepModels = z.object({ plan: stepModel, code: stepModel, review: stepModel }).strict();
const router = Router();
import { TICKET_GROUPS } from '../services/paging';
const uuid = z.string().uuid();
// Code-host logins whose reviews and comments count as feedback on the agent's PRs.
const reviewersSchema = z.array(z.string().trim().min(1).max(100)).max(50);
const runLimit = (name: RunLimit) => {
  const { min, max } = RUN_LIMITS[name];
  return z.number().refine((value) => Number.isInteger(value) && value >= min && value <= max, `${name} must be a whole number from ${min.toLocaleString('en-US')} to ${max.toLocaleString('en-US')}`);
};
export const executionPolicySchema = z.object({ maxChangedFiles: runLimit('maxChangedFiles').default(20), sandboxCpus: z.number().min(0.5).max(64).optional(), sandboxMemoryMb: z.number().int().min(512).max(262144).optional(), sandboxMaxProcesses: z.number().int().min(64).max(32768).optional(), checkTimeoutSeconds: z.number().int().min(30).max(7200).optional(), maxFileBytes: z.number().int().min(1000).max(50_000_000).optional(), maxReportBytes: z.number().int().min(0).max(500_000_000).optional(), protectedPaths: z.array(z.string()).optional(), maxToolOutputChars: z.number().int().min(1000).max(TOOL_OUTPUT_CEILINGS.maxOutputChars).optional(), maxReadLines: z.number().int().min(50).max(TOOL_OUTPUT_CEILINGS.maxReadLines).optional(), setupTimeoutSeconds: z.number().int().min(60).max(7200).optional(), maxAgentSteps: runLimit('maxAgentSteps').optional(), maxRunSeconds: runLimit('maxRunSeconds').optional(), maxRunTokens: runLimit('maxRunTokens').optional(), maxInstructionChars: runLimit('maxInstructionChars').optional(), maxFollowUpRounds: z.number().int().min(0).max(50).optional(), botRoundsStart: z.boolean().optional(), maxBotRounds: z.number().int().min(0).max(50).optional(), maxFailedRounds: z.number().int().min(0).max(20).optional(), maxSetupAncestors: z.number().int().min(0).max(20).optional(), ticketSettleSeconds: z.number().int().min(0).max(3600).optional(), maxTestChangeLines: z.number().int().min(0).max(500).optional() });
router.post('/repositories', validate(z.object({ body: z.object({ projectId: uuid, owner: z.string().regex(/^[a-zA-Z0-9_.-]+$/), name: z.string().regex(/^[a-zA-Z0-9_.-]+$/), defaultBranch: z.string().regex(/^[a-zA-Z0-9_./-]+$/).default('main'), provider: z.nativeEnum(IntegrationType).default('GITHUB'), connectionId: uuid.optional(), githubInstallationId: z.string().min(1).optional(), reviewers: reviewersSchema.default([]), reviewBots: reviewersSchema.default([]), verificationConfig: verificationConfigSchema.default({}), executionPolicy: executionPolicySchema.default({}) }).refine((body) => body.connectionId || body.githubInstallationId, { message: 'connectionId is required (githubInstallationId still works for GitHub)', path: ['connectionId'] }) })), createRepository);
router.patch('/repositories/:id', validate(z.object({ params: z.object({ id: uuid }), body: z.object({ verificationConfig: verificationConfigSchema.optional(), executionPolicy: executionPolicySchema.optional(), reviewers: reviewersSchema.optional(), reviewBots: reviewersSchema.optional(), setupSecrets: secretsSchema.nullable().optional(), testSecrets: secretsSchema.nullable().optional(), environmentProposal: z.null().optional() }).strict().refine((body) => Object.keys(body).length > 0, 'nothing to update') })), updateRepository);
router.post('/repositories/:id/environment/approve', validate(z.object({ params: z.object({ id: uuid }), body: z.object({ proposalHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict() })), approveEnvironment);
router.get('/repositories', listRepositories);
const integrationConfig = z.record(z.unknown()).refine((config) => config.approvers === undefined || (Array.isArray(config.approvers) && config.approvers.every((approver) => typeof approver === 'string' && approver.trim() !== '')), { message: 'approvers must be a list of tracker user names or ids', path: ['approvers'] }).refine((config) => config.taskTypes === undefined || taskTypeLabelsSchema.safeParse(config.taskTypes).success, { message: 'taskTypes maps a task type to its labels; a label can mark one type only', path: ['taskTypes'] });
router.post('/integrations', validate(z.object({ body: z.object({ projectId: uuid, type: z.nativeEnum(IntegrationType), name: z.string().min(1), config: integrationConfig }) })), createIntegration);
router.patch('/integrations/:id', validate(z.object({ params: z.object({ id: uuid }), body: z.object({ config: integrationConfig.optional(), enabled: z.boolean().optional() }).strict().refine((body) => body.config !== undefined || body.enabled !== undefined, { message: 'give config or enabled' }) })), updateIntegration);
router.get('/integrations', listIntegrations);
router.post('/integrations/:id/sync', validate(z.object({ params: z.object({ id: uuid }) })), syncIntegration);
router.get('/work-items', listWorkItems);
router.get('/work-items/:id', validate(z.object({ params: z.object({ id: uuid }) })), getWorkItem);
router.post('/executions', validate(z.object({ body: z.object({ projectId: uuid, workItemId: uuid, repositoryId: uuid }) })), startExecution);
router.get('/executions', validate(z.object({ query: z.object({ projectId: z.string().optional(), repositoryId: uuid.optional(), workItemId: uuid.optional() }) })), listExecutions);
router.get('/setup', getSetupStatus);
const apiKey = z.string().trim().min(1).max(500);
const setupKey = { projectId: uuid.optional(), provider: providerName, apiKey: apiKey.optional() };
router.get('/setup/model', getSetupModel);
router.post('/setup/models', validate(z.object({ body: z.object(setupKey).strict() })), listSetupModels);
router.post('/setup/model', validate(z.object({ body: z.object({ ...setupKey, model: modelName, steps: stepModels.optional(), keys: z.record(setupKey.provider, apiKey).optional() }).strict() })), saveSetupModel);
const projectName = z.string().trim().min(1).max(80);
router.post('/setup/project/add', validate(z.object({ body: z.object({ name: projectName }).strict() })), addSetupProject);
router.post('/setup/project/remove', validate(z.object({ body: z.object({ projectId: uuid }).strict() })), removeSetupProject);
// A name, or the monthly allowance (null: each run has its own limit); what is left out stays.
router.post('/setup/project', validate(z.object({ body: z.object({ projectId: uuid, name: projectName.optional(), monthlyTokens: z.number().int().min(1_000_000).max(1_000_000_000).nullable().optional() }).strict() })), saveSetupProject);
const repoName = z.string().regex(/^[a-zA-Z0-9_.-]+$/).max(100);
router.get('/setup/github', getSetupGithub);
router.post('/setup/github/app', validate(z.object({ body: z.union([z.object({ code: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/) }).strict(), z.object({ appId: z.string().regex(/^[0-9]{1,20}$/), privateKey: z.string().max(6000).regex(/PRIVATE KEY/) }).strict()]) })), saveSetupGithubApp);
router.post('/setup/github/repository', validate(z.object({ body: z.object({ installationId: z.string().regex(/^[0-9]{1,20}$/), owner: repoName, name: repoName, projectId: uuid.optional() }).strict() })), connectSetupRepository);
const ticketAnswers = { source: z.nativeEnum(IntegrationType), repositoryId: uuid, values: z.record(z.union([z.string().max(500), z.array(z.string().max(200)).max(20)])), replaces: uuid.optional() };
router.get('/setup/repositories', getSetupRepositories);
router.post('/setup/repositories/people', validate(z.object({ body: z.object({ repositoryId: uuid }).strict() })), listSetupRepositoryPeople);
router.post('/setup/repositories/move', validate(z.object({ body: z.object({ repositoryId: uuid, projectId: uuid }).strict() })), moveSetupRepository);
router.post('/setup/repositories/reviewers', validate(z.object({ body: z.object({ repositoryId: uuid, reviewers: reviewersSchema, reviewBots: reviewersSchema }).strict() })), saveSetupReviewers);
// Only the five limits the page shows; one left out goes back to the default.
export const runLimitsSchema = z.object({ repositoryId: uuid, maxRunSeconds: runLimit('maxRunSeconds').optional(), maxAgentSteps: runLimit('maxAgentSteps').optional(), maxRunTokens: runLimit('maxRunTokens').optional(), maxChangedFiles: runLimit('maxChangedFiles').optional(), maxInstructionChars: runLimit('maxInstructionChars').optional() }).strict();
router.post('/setup/repositories/limits', validate(z.object({ body: runLimitsSchema })), saveSetupLimits);
router.get('/setup/tickets', getSetupTickets);
router.post('/setup/tickets/fields', validate(z.object({ body: z.object(ticketAnswers).strict() })), listSetupTicketFields);
router.post('/setup/tickets/check', validate(z.object({ body: z.object({ ...ticketAnswers, approvers: z.string().max(500), taskTypes: typedLabelsSchema.default({}) }).strict() })), checkSetupTickets);
router.post('/setup/tickets', validate(z.object({ body: z.object({ ...ticketAnswers, approvers: z.string().max(500), taskTypes: typedLabelsSchema.default({}), confirmed: z.string().regex(/^[0-9]{1,6}$/) }).strict() })), saveSetupTickets);
router.post('/setup/tickets/remove', validate(z.object({ body: z.object({ id: uuid }).strict() })), removeSetupTickets);
router.post('/setup/tickets/edit', validate(z.object({ body: z.object({ id: uuid }).strict() })), editSetupTickets);
router.get('/executions/tickets', validate(z.object({ query: z.object({ repositoryId: uuid.optional(), group: z.enum(TICKET_GROUPS).optional(), page: z.coerce.number().int().min(1).optional(), size: z.coerce.number().int().min(1).max(100).optional() }) })), listTickets);
router.get('/executions/:id', validate(z.object({ params: z.object({ id: uuid }) })), getExecution);
router.get('/executions/:id/tool-calls', validate(z.object({ params: z.object({ id: uuid }) })), getToolCalls);
router.get('/executions/:id/diff', validate(z.object({ params: z.object({ id: uuid }) })), getDiff);
router.post('/executions/:id/plans', validate(z.object({ params: z.object({ id: uuid }), body: z.object({ summary: z.string().min(1), acceptanceCriteria: z.array(z.unknown()).min(1), tasks: z.array(z.object({ key: z.string().min(1), title: z.string().min(1), description: z.string().min(1), type: z.string().optional(), dependsOn: z.array(z.string()).optional() })).min(1).max(20) }) })), createPlan);
router.post('/executions/:id/cancel', validate(z.object({ params: z.object({ id: uuid }), body: z.object({ reason: z.string().min(1).max(2000).optional() }).strict().optional() })), cancel);
router.post('/executions/:id/retry', validate(z.object({ params: z.object({ id: uuid }), body: z.object({ models: stepModels.optional() }).strict().optional() })), retry);
router.post('/executions/:id/approvals/:type', validate(z.object({ params: z.object({ id: uuid, type: z.enum(['plan', 'publish']) }), body: z.object({ approved: z.boolean(), snapshotHash: z.string().regex(/^[a-f0-9]{64}$/), comment: z.string().max(2000).optional(), revise: z.boolean().optional(), answers: z.array(z.union([z.number().int().positive(), z.string().trim().min(1).max(1000), z.null()])).max(10).optional(), models: stepModels.optional() }).refine((body) => !body.revise || (!body.approved && !!body.comment?.trim()), { message: 'revise needs approved: false and the feedback as comment', path: ['revise'] }).refine((body) => !body.models || body.approved || body.revise, { message: 'models go with approving a plan or asking for a new one', path: ['models'] }) })), approve);
export default router;
