import { Prisma } from "@prisma/client";
import axios from "axios";
import crypto from "node:crypto";
import { z } from "zod";
import { AppError } from "../errors/AppError";
import { getAllPages, getInstallationToken } from "./githubApp";
import { describeError } from "../utils/safeError";
import { IssueTrackerAdapter, NormalizedWorkItem, SetupRepository, TrackerComment } from "./types";

// Other keys (approvers) are the tracker-neutral settings; the route checks those.
const githubIssuesConfigSchema = z.object({
  installationId: z.string().min(1),
  // The repository whose issues are the tickets; repositoryId is where the change is made.
  owner: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  repo: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  // GitHub's label filter is a comma-separated list, so a comma cannot be part of the name.
  eligibleLabel: z.string().min(1).max(50).regex(/^[^,]+$/),
  repositoryId: z.string().uuid(),
});
type GithubIssuesConfig = z.infer<typeof githubIssuesConfigSchema>;

export interface GithubIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  labels: Array<{ id: number; name: string }>;
  /** Present on pull requests, which GitHub lists among the issues. */
  pull_request?: unknown;
}

export interface GithubIssueReply {
  id: number;
  body?: string | null;
  created_at: string;
  user: { id: number; login: string } | null;
}

/**
 * Open issues carrying the eligible label, as work items. The revision is the
 * title and body only: teams relabel issues while they are worked on, and that
 * must not plan the ticket again.
 */
export const toWorkItems = (
  issues: GithubIssue[],
  config: Pick<GithubIssuesConfig, "owner" | "repo" | "eligibleLabel">,
): NormalizedWorkItem[] => {
  // GitHub names are case-insensitive: retyping the config must not make every issue a new ticket.
  const boardId = `${config.owner}/${config.repo}`.toLowerCase();
  return issues
    .filter((issue) =>
      !issue.pull_request &&
      issue.labels.some((label) => label.name.toLowerCase() === config.eligibleLabel.toLowerCase()),
    )
    .map((issue) => ({
      // Issue numbers repeat between repositories; a work item's id must not.
      externalId: `${boardId}#${issue.number}`,
      boardId,
      title: issue.title,
      description: issue.body,
      labels: issue.labels.map(({ id, name }) => ({ id, name })),
      sourceUrl: issue.html_url,
      revisionHash: crypto
        .createHash("sha256")
        .update(JSON.stringify({ title: issue.title, body: issue.body ?? "" }))
        .digest("hex"),
      rawSnapshot: issue as unknown as Prisma.InputJsonObject,
    }));
};

export const toComments = (replies: GithubIssueReply[]): TrackerComment[] =>
  replies
    .map((reply) => ({
      id: String(reply.id),
      authorId: String(reply.user?.id ?? ""),
      authorName: reply.user?.login ?? "",
      text: reply.body ?? "",
      createdAt: new Date(reply.created_at),
    }))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

const headersFor = async (config: Record<string, unknown>) => ({
  Authorization: `Bearer ${await getInstallationToken((config as unknown as GithubIssuesConfig).installationId)}`,
  Accept: "application/vnd.github+json",
});

/**
 * Names the repository lists under `what` (collaborators, labels), as choices for the page.
 * Undefined when GitHub will not list them or lists none, so the page falls back to typing instead of failing.
 */
const listed = async (repository: SetupRepository, what: "collaborators" | "labels", nameOf: (item: { login?: string; name?: string }) => string | undefined) => {
  if (repository.provider !== "GITHUB" || !repository.installationId) return undefined;
  try {
    const found = await getAllPages<{ login?: string; name?: string }>(`https://api.github.com/repos/${repository.owner}/${repository.name}/${what}`, await headersFor({ installationId: repository.installationId }));
    const names = found.map(nameOf).filter((name): name is string => Boolean(name));
    return names.length ? names.map((name) => ({ value: name, label: name })) : undefined;
  } catch (error) {
    console.warn(`GitHub ${what} of ${repository.owner}/${repository.name}: ${describeError(error)}`);
    return undefined;
  }
};

/** From the ticket's own id, not the config: a project can connect the issues of several repositories. */
export const issueUrl = (externalId: string) => {
  const match = /^([a-z0-9_.-]+\/[a-z0-9_.-]+)#(\d+)$/.exec(externalId);
  if (!match) throw new Error(`Not a GitHub issue id: ${externalId}`);
  return `https://api.github.com/repos/${match[1]}/issues/${match[2]}`;
};

export const githubIssuesAdapter: IssueTrackerAdapter = {
  type: "GITHUB_ISSUES",
  externalSystem: "GITHUB_ISSUES",
  configSchema: githubIssuesConfigSchema,
  setup: {
    name: "GitHub Issues",
    fields: async (_values, repository) => {
      // Anyone can comment on a public repository's issue: only collaborators are offered as approvers.
      const [labels, people] = await Promise.all([
        // A comma cannot be in the label GitHub filters on (the config schema refuses it).
        listed(repository, "labels", (label) => (label.name && !label.name.includes(",") ? label.name : undefined)),
        listed(repository, "collaborators", (person) => person.login),
      ]);
      const help = "The issues of the repository chosen above. Add this label to an issue on GitHub.";
      return {
        more: false,
        fields: [
          labels
            ? { key: "eligibleLabel", label: "Pick up issues with the label", kind: "select", options: labels, help: `${help} For a new label, create it on GitHub first.` }
            : { key: "eligibleLabel", label: "Pick up issues with the label", kind: "text", help },
        ],
        people,
      };
    },
    config: (values, repository) => {
      if (repository.provider !== "GITHUB" || !repository.installationId) throw AppError.badRequest("GitHub Issues needs a repository connected on GitHub");
      const label = typeof values.eligibleLabel === "string" ? values.eligibleLabel.trim() : "";
      return { installationId: repository.installationId, owner: repository.owner, repo: repository.name, eligibleLabel: label, repositoryId: repository.id };
    },
    source: (config) => `${String(config.owner)}/${String(config.repo)} ${String(config.eligibleLabel)}`.toLowerCase(),
    describe: async (config) => [
      { label: "Issues of", value: `${String(config.owner)}/${String(config.repo)}` },
      { label: "Label", value: String(config.eligibleLabel) },
    ],
  },

  async fetchEligibleItems(rawConfig) {
    const config = rawConfig as unknown as GithubIssuesConfig;
    const issues = await getAllPages<GithubIssue>(
      `https://api.github.com/repos/${config.owner}/${config.repo}/issues`,
      await headersFor(rawConfig),
      { state: "open", labels: config.eligibleLabel },
    );
    return { repositoryId: config.repositoryId, items: toWorkItems(issues, config) };
  },

  async comment(rawConfig, externalId, text) {
    await axios.post(`${issueUrl(externalId)}/comments`, { body: text }, { headers: await headersFor(rawConfig), timeout: 15000 });
  },

  async fetchComments(rawConfig, externalId, since) {
    // `since` filters on the last edit; callers check when each was written.
    const replies = await getAllPages<GithubIssueReply>(`${issueUrl(externalId)}/comments`, await headersFor(rawConfig), { since: since.toISOString() });
    return toComments(replies);
  },

  closing: {
    // shortcut: GitHub's keyword, so it assumes the pull request is on GitHub, the only code host today.
    line: (externalId) => `Closes ${externalId}`,
    async isClosed(rawConfig, externalId) {
      const { data } = await axios.get<{ state: string }>(issueUrl(externalId), { headers: await headersFor(rawConfig), timeout: 15000 });
      return data.state === "closed";
    },
  },
};
