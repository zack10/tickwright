import { Request, Response } from "express";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { asyncHandler } from "../middleware/asyncHandler";
import { keepStoredKeys, protectAgentConfig, redactAgent } from "../utils/agentConfig";

export const createAgent = asyncHandler(async (req: Request, res: Response) => {
  const {
    name,
    description,
    config,
    projectId,
    provider,
    model,
    baseInstructions,
  } = req.body;
  const agent = await prisma.agent.create({
    data: {
      name,
      description,
      config: protectAgentConfig(config),
      projectId,
      provider,
      model,
      baseInstructions,
    },
  });
  res.status(201).json(redactAgent(agent));
});

export const getAgents = asyncHandler(async (_req: Request, res: Response) => {
  const agents = await prisma.agent.findMany({
    include: { skills: true, resources: true },
  });
  res.status(200).json(agents.map((agent) => redactAgent(agent)));
});

export const getAgentById = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const agent = await prisma.agent.findUnique({
      where: { id },
      include: { skills: true, resources: true },
    });
    if (!agent) {
      throw AppError.notFound("Agent not found");
    }
    res.status(200).json(redactAgent(agent));
  },
);

export const updateAgent = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const {
    name,
    description,
    config,
    projectId,
    provider,
    model,
    baseInstructions,
  } = req.body;
  // The stored keys, so an update that does not mention one keeps it (the API never returns them).
  const current = await prisma.agent.findUnique({ where: { id }, select: { config: true, provider: true } });
  if (!current) throw AppError.notFound("Agent not found");
  const providerChanged = provider !== undefined && provider !== current.provider;
  const agent = await prisma.agent.update({
    where: { id },
    data: {
      name,
      description,
      config: keepStoredKeys(current.config, protectAgentConfig(config), providerChanged),
      projectId,
      provider,
      model,
      baseInstructions,
    },
  });
  res.status(200).json(redactAgent(agent));
});

export const deleteAgent = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  await prisma.agent.delete({ where: { id } });
  res.status(204).send();
});
