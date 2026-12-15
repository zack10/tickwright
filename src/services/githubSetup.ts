// The setup page's GitHub step: store the app's key, then connect repositories it is installed on.
import crypto from "node:crypto";
import prisma from "../db";
import { AppError } from "../errors/AppError";
import { appCredentials } from "../integrations/githubApp";
import { appInfo, appManifest, convertManifestCode, installationRepositories } from "../integrations/githubAppSetup";
import { describeError } from "../utils/safeError";
import { sealIntegrationConfig } from "./integrationConfigService";
import { SETUP_PROJECT } from "./modelSetup";

const fromGithub = async <T>(work: () => Promise<T>, message: string) => {
  try {
    return await work();
  } catch (error) {
    console.warn(`${message} ${describeError(error)}`);
    throw AppError.badRequest(message);
  }
};

// In any project: a repository can be stored only once.
const connectedNames = async () =>
  new Set((await prisma.repository.findMany({ where: { provider: "GITHUB" }, select: { owner: true, name: true } })).map((item) => `${item.owner}/${item.name}`.toLowerCase()));

export const githubSetup = async () => {
  const app = await appCredentials();
  if (!app) return { app: null, manifest: appManifest(crypto.randomBytes(3).toString("hex")), repositories: [] };
  return fromGithub(async () => {
    const [info, available, connected] = await Promise.all([appInfo(app.appId, app.privateKey), installationRepositories(), connectedNames()]);
    return {
      app: { source: app.source, ...info },
      manifest: null,
      repositories: available.map((item) => ({ ...item, connected: connected.has(`${item.owner}/${item.name}`.toLowerCase()) })),
    };
  }, "GitHub did not answer for this app. Check its ID and private key.");
};

/** Stores the app, from a manifest code or a pasted key, once GitHub accepts it. */
export const saveGithubApp = async (input: { code: string } | { appId: string; privateKey: string }) => {
  // shortcut: a stored app is replaced only by deleting its row; add a disconnect action when someone needs it.
  if (await appCredentials()) throw AppError.conflict("A GitHub App is already connected");
  const app = "code" in input ? await fromGithub(() => convertManifestCode(input.code), "GitHub did not accept that code. Start again.") : input;
  await fromGithub(() => appInfo(app.appId, app.privateKey), "GitHub did not accept that app ID and private key.");
  await prisma.hostApp.create({ data: { provider: "GITHUB", encryptedConfig: sealIntegrationConfig({ appId: app.appId, privateKey: app.privateKey }) } });
  return githubSetup();
};

export const connectRepository = async ({ installationId, owner, name }: { installationId: string; owner: string; name: string }) => {
  // Only what GitHub itself lists for the app can be connected.
  const found = (await fromGithub(installationRepositories, "GitHub did not list the app's repositories.")).find(
    (item) => item.installationId === installationId && item.owner === owner && item.name === name,
  );
  if (!found) throw AppError.badRequest("The app has no access to that repository");
  const project =
    (await prisma.project.findFirst({ where: { name: SETUP_PROJECT }, orderBy: { createdAt: "asc" } })) ?? (await prisma.project.create({ data: { name: SETUP_PROJECT } }));
  if ((await connectedNames()).has(`${owner}/${name}`.toLowerCase())) return githubSetup();
  const connectionName = `GitHub ${installationId}`;
  const connection = await prisma.integrationConnection.upsert({
    where: { projectId_type_name: { projectId: project.id, type: "GITHUB", name: connectionName } },
    create: { projectId: project.id, type: "GITHUB", name: connectionName, encryptedConfig: sealIntegrationConfig({ installationId }) },
    update: {},
  });
  await prisma.repository.create({
    data: { projectId: project.id, owner, name, defaultBranch: found.defaultBranch, provider: "GITHUB", connectionId: connection.id, verificationConfig: {}, executionPolicy: {} },
  });
  return githubSetup();
};
