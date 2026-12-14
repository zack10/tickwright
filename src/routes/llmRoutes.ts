import { Router } from "express";
import { AppError } from "../errors/AppError";
import { asyncHandler } from "../middleware/asyncHandler";
import { validate } from "../middleware/validate";
import prisma from "../db";
import { createModelPriceSchema, discoverProviderSchema, modelPriceIdSchema, providerQuerySchema, usageSummarySchema } from "../schemas";
import { LLMService } from "../services/llm/LLMService";
import { getProviderRegistry } from "../services/llm/registry";
import { keptSummaries, MAX_RANGE_DAYS, RunOutcome, RunsPage, usageSummary } from "../services/usageSummary";

const router = Router();
const llmService = new LLMService();

router.get("/providers", (_req, res) => {
  const registry = getProviderRegistry();
  res.json({
    providers: registry.list().map((provider) => provider.key),
    details: registry.list(),
    default: { provider: registry.defaultProvider, model: registry.defaultModel },
  });
});

router.post(
  "/discover",
  validate(discoverProviderSchema),
  asyncHandler(async (req, res) => {
    const { provider, apiKey } = req.body;
    const result = await llmService.discover(provider, apiKey);
    res.json(result);
  }),
);

router.get(
  "/models",
  validate(providerQuerySchema),
  asyncHandler(async (req, res) => {
    const provider = req.query.provider as string;
    const apiKey = req.header("x-provider-api-key");
    const models = await llmService.listModels(provider, apiKey);
    res.json({ models });
  }),
);

// Tokens all model calls used today (UTC), against LLM_DAILY_TOKEN_LIMIT.
router.get(
  "/usage/today",
  asyncHandler(async (_req, res) => {
    res.json(await llmService.usageToday());
  }),
);

// The Cost tab: tokens by day, model, purpose, repository and run for a period (30 days back by default), with today's figure against the limit.
router.get(
  "/usage/summary",
  validate(usageSummarySchema),
  asyncHandler(async (req, res) => {
    const { from, to, repositoryId, model, outcome, sort, descending, page, size } = req.query as Record<string, string | undefined>;
    const end = to ? new Date(to) : new Date();
    const start = from ? new Date(from) : new Date(end.getTime() - 30 * 86_400_000);
    if (start >= end) throw AppError.badRequest("from must be before to");
    if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * 86_400_000) throw AppError.badRequest(`The period is at most ${MAX_RANGE_DAYS} days`);
    const summary = await usageSummary({ from: start, to: end, repositoryId, model, outcome: outcome as RunOutcome | undefined, runsPage: {
      sort: sort as RunsPage["sort"],
      descending: descending === undefined ? undefined : descending === "true",
      page: page === undefined ? undefined : Number(page),
      size: size === undefined ? undefined : Number(size),
    } }, JSON.stringify([from, to, repositoryId, model, outcome]));
    res.json({ ...summary, today: await llmService.usageToday() });
  }),
);

// What the Cost tab's dollars are computed from. Not on the web relay: a price is set with a request that carries the API token.
router.get(
  "/prices",
  asyncHandler(async (_req, res) => {
    res.json({ prices: await prisma.modelPrice.findMany({ orderBy: [{ provider: "asc" }, { model: "asc" }, { validFrom: "desc" }] }) });
  }),
);

router.post(
  "/prices",
  validate(createModelPriceSchema),
  asyncHandler(async (req, res) => {
    const { validFrom, ...price } = req.body as { provider: string; model: string; inputPer1M: number; cachedPer1M?: number; outputPer1M: number; validFrom?: string; source?: string };
    const from = validFrom ? new Date(validFrom) : new Date();
    const exists = await prisma.modelPrice.findUnique({ where: { provider_model_validFrom: { provider: price.provider, model: price.model, validFrom: from } } });
    if (exists) throw AppError.conflict("This model already has a price from that date: delete it first, or give another validFrom");
    keptSummaries.clear(); // the dollars change with a price
    res.status(201).json({ price: await prisma.modelPrice.create({ data: { ...price, validFrom: from } }) });
  }),
);

router.delete(
  "/prices/:id",
  validate(modelPriceIdSchema),
  asyncHandler(async (req, res) => {
    const gone = await prisma.modelPrice.deleteMany({ where: { id: req.params.id } });
    if (!gone.count) throw AppError.notFound("No such price");
    keptSummaries.clear();
    res.status(204).end();
  }),
);

router.get(
  "/usage",
  validate(providerQuerySchema),
  asyncHandler(async (req, res) => {
    const provider = req.query.provider as string;
    const usage = await llmService.getUsage(provider);
    if (!usage.available) res.status(501);
    res.json({ usage });
  }),
);

router.use(() => {
  throw AppError.notFound("LLM endpoint not found");
});

export default router;
