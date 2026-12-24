export interface DiffReviewResult {
  passed: boolean;
  issues: string[];
}

const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH |)PRIVATE KEY-----/i,
  // One unbroken value: a test's made-up "secret\n... ERROR forged" is data, not a key (row 70, c9ab164b).
  /\b(?:api[_-]?key|secret|token|password)\b\s*[:=]\s*["'][^"'\s\\]{12,}["']/i,
  // GitHub classic, app installation, OAuth, user-to-server, refresh tokens.
  /\bgh[pousr]_[a-z0-9_]{20,}\b/i,
  /\bgithub_pat_[a-z0-9_]{20,}\b/i,
  // OpenAI / Anthropic style keys (sk-..., sk-proj-..., sk-ant-...).
  /\bsk-[a-z0-9_-]{20,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/,
  // Basic-auth credentials embedded in URLs.
  /:\/\/[^/\s:@]+:[^/\s@]{8,}@/,
];

// Words of a legal notice, not the bare word "license", which code uses for its own things (licenseKey).
const LEGAL_TEXT = /\bcopyright\b|©|SPDX-License-Identifier|\blicen[cs]ed under\b|\ball rights reserved\b|\bpermission is hereby granted\b/i;

/** Added lines (their start: a minified file is one line, too long for a command) that read like a copyright or licence notice: an invented "Copyright (C) 2024 Google Inc." reached a finished change (limitation 52). */
export const addedLegalLines = (diff: string) => {
  const found: Array<{ file: string; text: string }> = [];
  let file = "";
  let inHunk = false;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (!inHunk && line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "");
    else if (inHunk && line.startsWith("+") && LEGAL_TEXT.test(line)) found.push({ file, text: line.slice(1).trim().slice(0, 500) });
  }
  return found;
};

const MAX_LEGAL_LINES = 10;

/** What the approver should look at that no check judges, each a sentence of its own. */
export const describeForApprover = (legal: Array<{ file: string; text: string }>, dependencyFilesUnknown: boolean) => [
  ...legal.slice(0, MAX_LEGAL_LINES).map(({ file, text }) => `New legal text in ${file}, not used in the project before: "${text.slice(0, 200)}"`),
  ...(legal.length > MAX_LEGAL_LINES ? [`${legal.length - MAX_LEGAL_LINES} more new lines of legal text`] : []),
  ...(dependencyFilesUnknown ? ["This repository's settings do not name its dependency files (toolchain.dependencyFiles), so a change to one is not stopped. Look for one in the changed files."] : []),
];

export const reviewDiffSafety = (
  diff: string,
  files: string[],
  /** The repository's setup secrets: never in a change, though the agent should never have seen them. */
  knownSecrets: string[] = [],
): DiffReviewResult => {
  const issues: string[] = [];

  if (!diff.trim()) {
    issues.push("Diff is empty.");
  }

  // Manifests and lockfiles are the toolchain's protectedPaths, checked on the final diff in
  // enforce_policy; a fixed Node list here refused every registered test (limitation 68).
  for (const file of files) {
    if (file.startsWith(".github/")) {
      issues.push(`Diff modifies GitHub automation path: ${file}`);
    }
  }

  const addedLines = diff
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"));
  const secrets = knownSecrets.filter((secret) => secret.length >= 8);
  for (const line of addedLines) {
    if (SECRET_PATTERNS.some((pattern) => pattern.test(line)) || secrets.some((secret) => line.includes(secret))) {
      issues.push("Diff appears to add a secret or credential.");
      break;
    }
  }

  if (diff.length > 200_000) {
    issues.push("Diff is too large for safe automated review.");
  }

  return { passed: issues.length === 0, issues };
};
