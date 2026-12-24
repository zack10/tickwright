export interface Repository {
  id: string;
  name: string;
  project: string;
  reviewers: string[];
  reviewBots: string[];
  sources: Array<{ name: string; details: Array<{ label: string; value: string }>; error: string | null; checkedAt: string | null }>;
  environment: { hash: string; image?: string; setup: string[]; checks: Record<string, string[]>; env: Record<string, string>; dependencyFiles?: string[]; rationale: string; runId: string } | null;
}

/** What a person has to do about a repository, the most pressing first. */
export const stateOf = (repository: Pick<Repository, "environment" | "sources">) => {
  if (repository.environment) return { tone: "warn", text: "Environment waits for you" };
  if (repository.sources.some((source) => source.error)) return { tone: "danger", text: "Not connected" };
  if (!repository.sources.length) return { tone: "", text: "No tickets" };
  return { tone: "ok", text: "Ready" };
};
