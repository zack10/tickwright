import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../../config";
import prisma from "../../db";
import { describeError } from "../../utils/safeError";
import { findSymlink, isGitPath, resolveInsideRoot } from "../../utils/safePath";
import type { Toolchain } from "../toolchain";
import { workspacePath } from "../workspaceService";
import type { RepositoryPolicy } from "./repoPolicy";

/**
 * A failed check, kept with its attempt, because the workspace is deleted when the run ends:
 * PR #40's round (4a6309a2) failed in verification only, and neither its log nor Maven's
 * reports could be read afterwards (roadmap row 87).
 */
export const DEFAULT_MAX_REPORT_BYTES = 20_000_000;

const FAILURE_LINE = /\b(errors?|fail(ed|s|ure|ures)?|exceptions?|panic(ked)?|fatal|assert\w*|caused by)\b/i;
const MAX_FAILURE_LINES = 80;
const MAX_FAILURE_CHARS = 6000;
const TAIL_CHARS = 3000;

/**
 * What the next attempt reads about a failed check: the lines that name a failure (wherever they
 * are in the output) with the line after each, then the output's end. The words are the ones test
 * runners and compilers print in any language; the end is kept for whatever they miss.
 */
export const describeFailedCheck = (script: string, output: string) => {
  const lines = output.split(/\r?\n/);
  const picked = new Set<number>();
  for (let i = 0; i < lines.length && picked.size < MAX_FAILURE_LINES; i++)
    if (FAILURE_LINE.test(lines[i])) [i, i + 1].filter((n) => n < lines.length).forEach((n) => picked.add(n));
  let named = "";
  let last = -2;
  for (const n of [...picked].sort((a, b) => a - b)) {
    const line = `${n === last + 1 ? "" : "...\n"}${lines[n].slice(0, 500)}\n`;
    if (named.length + line.length > MAX_FAILURE_CHARS) break;
    named += line;
    last = n;
  }
  return [
    `The "${script}" check failed in verification (a new container with only the repository's files).`,
    ...(named ? ["Lines of its output that name a failure:", named.trimEnd()] : []),
    "The end of its output:",
    output.slice(-TAIL_CHARS).trim(),
  ].join("\n");
};

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** Copies `from` into `to`, files only, no symlinks, until `budget` bytes; returns what it copied. */
const copyWithin = async (from: string, to: string, budget: { left: number }, copied: string[], relative: string) => {
  const stat = await fs.lstat(from);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const entry of (await fs.readdir(from)).sort()) await copyWithin(path.join(from, entry), path.join(to, entry), budget, copied, `${relative}/${entry}`);
    return;
  }
  if (!stat.isFile() || stat.size > budget.left) return;
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.copyFile(from, to);
  budget.left -= stat.size;
  copied.push(relative);
};

/**
 * Stores the failed check's whole output, and the report paths the toolchain names for it, as
 * LOG artifacts of the attempt. Never fails the run: what cannot be kept is logged.
 */
export const keepFailedCheck = async (
  executionId: string,
  attemptId: string,
  toolchain: Toolchain,
  failure: { script: string; output: string },
  policy: RepositoryPolicy | null,
) => {
  try {
    const dir = path.resolve(config.artifactRoot, executionId, attemptId);
    await fs.mkdir(dir, { recursive: true });
    const safeName = failure.script.replace(/[^a-zA-Z0-9_-]/g, "_");
    const logPath = path.join(dir, `${safeName}.log`);
    await fs.writeFile(logPath, failure.output, "utf8");
    await prisma.artifact.create({
      data: { executionId, attemptId, type: "LOG", name: `${failure.script}.log`, storagePath: logPath, sha256: sha256(failure.output), metadata: { check: failure.script, kind: "output", bytes: Buffer.byteLength(failure.output) } },
    });

    const reports = toolchain.reports?.[failure.script] ?? [];
    const budget = { left: policy?.maxReportBytes ?? DEFAULT_MAX_REPORT_BYTES };
    if (!reports.length || budget.left <= 0) return;
    const root = workspacePath(executionId);
    const target = path.join(dir, `${safeName}-reports`);
    const copied: string[] = [];
    const skipped: string[] = [];
    for (const report of reports) {
      const resolved = resolveInsideRoot(root, report);
      if (!resolved || isGitPath(resolved.relativePath) || findSymlink(root, resolved.relativePath)) {
        skipped.push(report);
        continue;
      }
      await copyWithin(resolved.fullPath, path.join(target, resolved.relativePath), budget, copied, resolved.relativePath).catch(() => skipped.push(report));
    }
    if (!copied.length) return;
    await prisma.artifact.create({
      data: {
        executionId,
        attemptId,
        type: "LOG",
        name: `${failure.script} reports`,
        storagePath: target,
        sha256: sha256(copied.join("\n")),
        metadata: { check: failure.script, kind: "reports", files: copied.slice(0, 500), fileCount: copied.length, skipped, budgetBytesLeft: budget.left },
      },
    });
  } catch (error) {
    console.error(`Could not keep the failed check of ${executionId}: ${describeError(error)}`);
  }
};
