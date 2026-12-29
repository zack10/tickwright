import { ChildProcess, execFile } from "node:child_process";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "../config";
import { findSymlink } from "../utils/safePath";
import { NonRetryableError } from "../utils/safeError";
import type { SandboxLimits } from "./agentGraph/repoPolicy";
import type { GitRemote } from "../integrations/types";
import {
  DevcontainerBuild,
  SANDBOX_ROOT,
  ServiceContainer,
  TestCoverage,
  Toolchain,
  commandText,
  describeTestCoverage,
} from "./toolchain";

const exec = promisify(execFile);
const safeId = (id: string) => {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error("Unsafe workspace id");
  }
  return id;
};
export const workspacePath = (id: string) =>
  path.resolve(config.workspaceRoot, safeId(id));

export const createWorkspace = async (id: string) => {
  const root = workspacePath(id);
  await fs.mkdir(root, { recursive: true });
  return root;
};
/** The id under which a run keeps the project from before its dependencies changed: every function here works on it as on a run's own. */
export const oldVersionId = (id: string) => `${id}-before`;

export const removeWorkspace = async (id: string) => {
  // Only a run (or a round) has one, never the copy itself or a publishing clone.
  if (!/-(before|publish)$/.test(id)) await removeWorkspace(oldVersionId(id));
  const root = workspacePath(id);
  await removeEnvironmentSnapshot(id);
  await removeServices(id);
  try {
    await fs.rm(root, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") throw error;
    // On Linux the container writes as root, so the host user may not be
    // able to delete those files; delete them from inside a container.
    await execDocker(
      dockerArgs(root, false, false, [
        "find",
        "/workspace",
        "-mindepth",
        "1",
        "-delete",
      ]),
    );
    await fs.rm(root, { recursive: true, force: true });
  }
};
// Repository-controlled config (hooks, fsmonitor, textconv) must never run
// with credentials or influence what is reviewed. core.fileMode is set per
// clone (cloneRepository), not forced here: forcing false dropped the agent's
// chmod +x from every diff (jq-2624 run 9, limitation 61).
const SAFE_GIT = "git -c core.hooksPath=/dev/null -c core.fsmonitor=false";
const SAFE_GIT_ARGS = [
  "git",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
];
/**
 * Sets core.fileMode from how a file written by the host looks in the
 * container: executable on a Windows bind mount (modes would be noise in every
 * diff), not on a Linux disk (modes are real and the agent's chmod must count).
 */
export const MODE_PROBE_SCRIPT =
  "if [ -x .git/mode-probe ]; then mode=false; else mode=true; fi; rm -f .git/mode-probe; git config core.fileMode $mode";
// The token is read from the container env and sent as an HTTP header, so it
// is never written to .git/config or placed on the docker command line. Only
// to the remote's origin, and only over HTTPS: a submodule on another host
// never gets it, and no submodule can use file://, ssh or ext:: transports.
const AUTH_GIT = `${SAFE_GIT} -c protocol.allow=never -c protocol.https.allow=always -c "http.$GIT_ORIGIN/.extraHeader=Authorization: Basic $(printf '%s:%s' "$GIT_USERNAME" "$GIT_TOKEN" | base64 -w0)"`;

/**
 * The container env for AUTH_GIT. The remote comes from an adapter and a
 * self-hosted URL from a connection's config, so it is checked here.
 */
export const gitRemoteEnv = (remote: GitRemote) => {
  let url: URL;
  try {
    url = new URL(remote.url);
  } catch {
    throw new Error("Git remote is not a URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("Git remote must be a plain https:// URL");
  if (!/^[a-zA-Z0-9._~-]+$/.test(remote.username))
    throw new Error("Unsafe git user name");
  return { GIT_REMOTE: url.href, GIT_ORIGIN: url.origin, GIT_USERNAME: remote.username };
};

// Clone, diff, reset and cleanup only: any image with git and a shell. The
// repository's own commands run in its toolchain's image instead.
const GIT_IMAGE = "node:20-bookworm";
/** Docker's resource flags for a container: the repository's limits, else the defaults. */
export const limitArgs = (limits?: SandboxLimits | null) => [
  "--cpus",
  String(limits?.sandboxCpus ?? 2),
  "--memory",
  `${limits?.sandboxMemoryMb ?? 2048}m`,
  "--pids-limit",
  String(limits?.sandboxMaxProcesses ?? 256),
];
const SETUP_TIMEOUT_MS = 900_000;

const envArgs = (env: Record<string, string> = {}) =>
  Object.entries(env).flatMap(([name, value]) => ["-e", `${name}=${value}`]);

// On a Linux host the workspace belongs to the host user, not the container's,
// and git refuses it ("dubious ownership"). We cloned it ourselves, so trust it;
// env config also covers git run by the repository's own checks, in any image.
const TRUST_WORKSPACE = envArgs({
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: SANDBOX_ROOT,
});

const dockerArgs = (
  root: string,
  network: boolean,
  withToken: boolean,
  command: string[],
  options: { image?: string; env?: Record<string, string>; services?: string; limits?: SandboxLimits | null; secretNames?: string[] } = {},
) => [
  "run",
  "--rm",
  ...limitArgs(options.limits),
  "--network",
  network ? "bridge" : (options.services ?? "none"),
  // `-e NAME` without a value makes docker read it from our process env.
  ...(withToken ? ["-e", "GIT_TOKEN"] : []),
  ...envArgs(options.env),
  // Values come from our process env (execDocker's secrets), never the command line.
  ...(options.secretNames ?? []).flatMap((name) => ["-e", name]),
  ...TRUST_WORKSPACE,
  ...workspaceMounts(root, !options.image),
  "-w",
  SANDBOX_ROOT,
  options.image ?? GIT_IMAGE,
  ...command,
];

/**
 * The repository's own commands (checks, the agent's commands) see .git
 * read-only: through it they could hide changes from the diff that is
 * reviewed and published (assume-unchanged, exclude entries, commits).
 * Only our git operations, in the git image, may write it.
 */
const workspaceMounts = (root: string, writableGit: boolean) => [
  "-v",
  `${root}:${SANDBOX_ROOT}`,
  ...(writableGit || !existsSync(path.join(root, ".git"))
    ? []
    : ["-v", `${path.join(root, ".git")}:${SANDBOX_ROOT}/.git:ro`]),
];

/** A failed docker run: its message holds the ends of both streams; `output` all of them, secrets masked. */
export class DockerRunError extends Error {
  constructor(message: string, readonly output: string) {
    super(message);
  }
}

/**
 * execFile's error message is the command line plus stderr only; failures
 * need the exit status and stdout too (npm prints test failures there).
 */
const dockerFailure = (error: unknown, secrets: string[] = []) => {
  const failure = error as {
    code?: unknown;
    signal?: unknown;
    killed?: boolean;
    stdout?: string;
    stderr?: string;
  };
  const tail = (text = "") =>
    secrets.filter(Boolean).reduce((masked, secret) => masked.split(secret).join("***"), text).trim().slice(-4000) ||
    "(empty)";
  const status = failure.killed
    ? `killed by ${failure.signal ?? "timeout"}`
    : `exit code ${failure.code ?? "unknown"}`;
  // The whole output too: PR #40's round kept only Spring's condition report and Maven's summary, not the exception (row 87).
  const all = (text = "") => secrets.filter(Boolean).reduce((masked, secret) => masked.split(secret).join("***"), text);
  return new DockerRunError(
    `docker run failed (${status})\nstderr:\n${tail(failure.stderr)}\nstdout:\n${tail(failure.stdout)}`,
    `docker run failed (${status})\nstdout:\n${all(failure.stdout)}\nstderr:\n${all(failure.stderr)}`,
  );
};

/**
 * What a long step (an image download, a devcontainer build, setup, a check before or after the
 * change) reports while it runs, so a person can see a run is alive and what
 * it is doing. `output` is the end of what it printed so far, secrets masked.
 */
export interface StepProgress {
  step: "download" | "build" | "setup" | "baseline" | "check";
  check?: string;
  command: string;
  elapsedSeconds: number;
  silentSeconds: number;
  possiblyHung: boolean;
  output: string;
}
export type ProgressReporter = (progress: StepProgress) => Promise<void>;
interface Progress {
  report: ProgressReporter;
  step: StepProgress["step"];
  check?: string;
  command: string[];
}

const PROGRESS_OUTPUT = 2000;
// Kept longer than what is reported, so a secret (at most 4000 characters)
// cut at the start of the buffer falls outside what is reported once masked.
const PROGRESS_BUFFER = PROGRESS_OUTPUT + 8000;
const mask = (text: string, secrets: string[]) =>
  secrets.filter(Boolean).reduce((masked, secret) => masked.split(secret).join("***"), text);

/**
 * Awaits a command, reporting its progress every EXECUTION_PROGRESS_INTERVAL_SECONDS.
 * Reports are written one at a time, and the last one before this returns:
 * events are numbered in order, so a report still being written would clash
 * with the step's next event.
 */
export const withProgress = async <T>(
  running: Promise<T> & { child?: ChildProcess },
  progress: Progress | undefined,
  secrets: string[] = [],
): Promise<T> => {
  const interval = config.executionProgressIntervalSeconds * 1000;
  if (!progress || !interval) return running;
  const started = Date.now();
  let lastOutput = started;
  let output = "";
  const take = (chunk: Buffer | string) => {
    output = (output + chunk.toString()).slice(-PROGRESS_BUFFER);
    lastOutput = Date.now();
  };
  running.child?.stdout?.on("data", take);
  running.child?.stderr?.on("data", take);
  let pending = Promise.resolve();
  const timer = setInterval(() => {
    const now = Date.now();
    const silentSeconds = Math.round((now - lastOutput) / 1000);
    const report: StepProgress = {
      step: progress.step,
      ...(progress.check ? { check: progress.check } : {}),
      command: commandText(progress.command),
      elapsedSeconds: Math.round((now - started) / 1000),
      silentSeconds,
      possiblyHung: config.executionHungAfterSeconds > 0 && silentSeconds >= config.executionHungAfterSeconds,
      output: mask(output, secrets).slice(-PROGRESS_OUTPUT),
    };
    // A lost report must never fail the step it describes.
    pending = pending.then(() => progress.report(report)).catch(() => undefined);
  }, interval);
  timer.unref();
  try {
    return await running;
  } finally {
    clearInterval(timer);
    await pending;
  }
};

/** `secrets` are passed by name (`-e NAME` in args) through our env, and masked in failures. */
const execDocker = async (args: string[], secrets: Record<string, string> = {}, timeout = 300_000, progress?: Progress) => {
  try {
    return await withProgress(
      exec("docker", args, {
        timeout,
        maxBuffer: 5_000_000,
        env: { ...process.env, ...secrets },
      }),
      progress,
      Object.values(secrets),
    );
  } catch (error) {
    throw dockerFailure(error, Object.values(secrets));
  }
};

/**
 * Downloads an image the machine does not have, with its own time limit. `docker run` would download it
 * inside the command's limit: the default image (4 GB) was cut off after 5 minutes (go-zero, 2026-12-24).
 * A plain error, not SetupFailedError: no other setup or proposal helps, but a retry may.
 */
export const ensureImage = async (image: string, report?: ProgressReporter) => {
  if (await exec("docker", ["image", "inspect", "--format", "{{.Id}}", image]).then(() => true, () => false)) return;
  const seconds = config.executionImagePullTimeoutSeconds;
  try {
    await withProgress(
      exec("docker", ["pull", image], { timeout: seconds * 1000, maxBuffer: 5_000_000 }),
      report && { report, step: "download", command: ["docker", "pull", image] },
    );
  } catch (error) {
    const { killed, stderr, message } = error as { killed?: boolean; stderr?: string; message: string };
    throw new Error(
      `Could not download the image ${image}: ${
        killed
          ? `it took more than ${seconds}s (EXECUTION_IMAGE_PULL_TIMEOUT_SECONDS). Run "docker pull ${image}" on the server, then retry`
          : (stderr?.trim() || message).slice(-1000)
      }`,
    );
  }
};

export const runDocker = async (
  id: string,
  command: string[],
  network = false,
) => {
  // Git commands here walk everything setup installed (e.g. a Rust target/
  // tree), so they get setup's bound, not the 5-minute default (found on fd).
  const result = await execDocker(
    dockerArgs(workspacePath(id), network, false, command),
    {},
    SETUP_TIMEOUT_MS,
  );
  return { stdout: result.stdout, stderr: result.stderr };
};

const assertSafeRepo = (...values: string[]) => {
  if (!values.every((value) => /^[a-zA-Z0-9_.-]+$/.test(value)))
    throw new Error("Unsafe repository identifier");
};

export const cloneWorkspace = async (
  id: string,
  remote: GitRemote,
  sha: string,
  token: string,
) => {
  assertSafeRepo(sha);
  const env = gitRemoteEnv(remote);
  await ensureImage(GIT_IMAGE);
  // Start from an empty directory so a partial earlier clone cannot wedge retries.
  await removeWorkspace(id);
  const root = await createWorkspace(id);
  // Submodules at the commit's recorded revisions; a no-op without .gitmodules.
  const script = `${AUTH_GIT} clone "$GIT_REMOTE" . && ${SAFE_GIT} checkout ${sha} && ${AUTH_GIT} submodule update --init --recursive`;
  await execDocker(dockerArgs(root, true, true, ["sh", "-c", script], { env }), { GIT_TOKEN: token });
  await fs.writeFile(path.join(root, ".git", "mode-probe"), "");
  await runDocker(id, ["sh", "-c", MODE_PROBE_SCRIPT]);
};

/** Untracked files git doesn't ignore; `directories` collapses whole new folders. */
const untrackedFiles = async (
  id: string,
  directories = false,
  which: "visible" | "ignored" | "all" = "visible",
) =>
  (
    await runDocker(id, [
      ...SAFE_GIT_ARGS,
      "ls-files",
      "-z",
      "--others",
      ...(which === "all" ? [] : ["--exclude-standard"]),
      ...(which === "ignored" ? ["--ignored"] : []),
      ...(directories ? ["--directory"] : []),
    ])
  ).stdout
    .split("\0")
    .filter(Boolean);

const excludeFromDiffs = async (id: string, entries: string[]) => {
  if (entries.length)
    await fs.appendFile(
      path.join(workspacePath(id), ".git", "info", "exclude"),
      entries.map((entry) => `/${entry.replace(/([*?[\\!#])/g, "\\$1")}\n`).join(""),
    );
};

/**
 * Runs `work` (a check) and keeps whatever it creates out of diffs and
 * resets: build output and caches a check writes (__pycache__, target/,
 * coverage) are never part of the change, whatever the language.
 */
export const keepOutputOutOfDiffs = async <T>(id: string, work: () => Promise<T>) => {
  const before = new Set(await untrackedFiles(id));
  try {
    return await work();
  } finally {
    await excludeFromDiffs(
      id,
      (await untrackedFiles(id)).filter((file) => !before.has(file)),
    );
  }
};

const setupContainer = (id: string) => `agent-setup-${safeId(id).toLowerCase()}`;
const snapshotImage = (id: string) => `agent-env-${safeId(id).toLowerCase()}`;

let imageQueue: Promise<unknown> = Promise.resolve();
/**
 * Runs Docker image changes (commit, tag, rmi) one at a time. On Docker's
 * containerd image store, removing an image while another run's `docker
 * commit` is in progress makes the committed image vanish ("No such image"),
 * which failed parallel setups. Never call it from inside `work`: it would
 * wait for itself. shortcut: in-process only; several worker processes on
 * one Docker need a host-wide lock (Phase 8).
 */
export const withImageLock = <T>(work: () => Promise<T>): Promise<T> => {
  const next = imageQueue.then(work, work);
  imageQueue = next.catch(() => undefined);
  return next;
};

/** Deletes an execution's environment snapshot, if it has one. */
export const removeEnvironmentSnapshot = async (id: string) => {
  await exec("docker", ["rm", "-f", setupContainer(id)]).catch(() => undefined);
  await withImageLock(() => exec("docker", ["rmi", "-f", snapshotImage(id)]).catch(() => undefined));
};

/**
 * Starting the image or running the setup command failed; the message is its
 * output. Not retried: the same command on the same commit fails the same way
 * (round 4b2fc2b7 ran a setup that runs the tests three times on a red commit).
 */
export class SetupFailedError extends NonRetryableError {
  name = "SetupFailedError";
}

/**
 * Builds the project's devcontainer (its Dockerfile or Compose service, and
 * its features) with the Dev Container CLI, the spec's reference
 * implementation, and returns the image. Network for base images, features
 * and packages, never the token. The CLI's `build` does not run
 * `initializeCommand` (the one command meant for the host), and is given
 * no lockfile so it writes nothing into the clone. Docker's layer cache keeps
 * an unchanged build quick. shortcut: BuildKit takes no --cpus/--memory, so a
 * build is limited only by its timeout; limit the builder once servers run it.
 */
export const buildEnvironmentImage = async (
  id: string,
  scope: string,
  build: DevcontainerBuild,
  timeoutMs = SETUP_TIMEOUT_MS,
  report?: ProgressReporter,
) => {
  const root = workspacePath(id);
  // A link could make the build read a host file or folder.
  for (const input of build.inputs)
    if (findSymlink(root, input)) throw new SetupFailedError(`${input} is a symlink, so the devcontainer was not built`);
  const built = `agent-build-tmp-${safeId(id).toLowerCase()}`;
  try {
    await withProgress(
      exec(
        process.execPath,
        [
          DEVCONTAINER_CLI, "build", "--workspace-folder", root, "--config", path.join(root, build.config),
          "--image-name", built, "--no-lockfile", "--oci-auth-hardening", "--log-format", "text",
        ],
        { timeout: timeoutMs, maxBuffer: 20_000_000, env: buildEnvironment() },
      ),
      report && { report, step: "build", command: ["devcontainer", "build", build.config] },
    );
  } catch (error) {
    throw new SetupFailedError(`building ${build.config} failed: ${dockerFailure(error).message}`);
  }
  return withImageLock(async () => {
    try {
      // Identical rebuilds get new IDs, so the tag is the image's content: the
      // environment cache stays valid while that is unchanged.
      const { stdout } = await execDocker(["image", "inspect", "--format", "{{json .RootFS.Layers}}{{json .Config}}", built]);
      const image = `agent-build-${safeId(scope).toLowerCase()}:${crypto.createHash("sha256").update(stdout).digest("hex").slice(0, 32)}`;
      await execDocker(["tag", built, image]);
      return image;
    } finally {
      await exec("docker", ["rmi", built]).catch(() => undefined);
    }
  });
};

const DEVCONTAINER_CLI = require.resolve("@devcontainers/cli/devcontainer.js");
// devcontainer.json's ${localEnv:NAME} and Compose's ${NAME} read the build's
// environment, so it gets only what Docker and the OS need, none of the app's secrets.
const BUILD_ENV = new Set(
  ["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
   "PROGRAMDATA", "PROGRAMFILES", "XDG_RUNTIME_DIR", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"],
);
const buildEnvironment = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => BUILD_ENV.has(name.toUpperCase()))),
  // Compose builds through Bake, which refuses the CLI's generated Dockerfile
  // (in the temp folder) unless file reads are allowed. readCompose refuses
  // every Compose path outside the repository instead.
  BUILDX_BAKE_ENTITLEMENTS_FS: "0",
});

/**
 * The toolchain's service containers (a database, a cache) for one run, on
 * an internal Docker network: the run's containers reach them by name, and
 * nothing on it reaches the internet. Started when a container that needs
 * them starts (setup, the sandbox, verification), so a resumed run gets them
 * back; removed with the workspace. Returns the network, or undefined when
 * the toolchain has no services.
 */
const servicesNetwork = (id: string) => `agent-net-${safeId(id).toLowerCase()}`;
const serviceContainer = (id: string, name: string) => `agent-svc-${safeId(id).toLowerCase()}-${name}`;
const SERVICES_LABEL = "agent.services";

export const startServices = async (id: string, toolchain: Toolchain, limits?: SandboxLimits | null) => {
  if (!toolchain.services?.length) return undefined;
  const network = servicesNetwork(id);
  const label = ["--label", `${SERVICES_LABEL}=${safeId(id)}`];
  const exists = await exec("docker", ["network", "inspect", network]).then(() => true, () => false);
  if (!exists) await execDocker(["network", "create", "--internal", ...label, network]);
  for (const service of toolchain.services) {
    const name = serviceContainer(id, service.name);
    const running = await exec("docker", ["inspect", "--format", "{{.State.Running}}", name]).then(
      (result) => result.stdout.trim() === "true",
      () => false,
    );
    if (running) continue;
    await exec("docker", ["rm", "-f", "-v", name]).catch(() => undefined);
    // The daemon pulls the image, so the internal network does not stop that.
    await execDocker(
      ["run", "-d", "--name", name, ...label, ...limitArgs(limits), "--network", network, "--network-alias", service.name, ...envArgs(service.env), service.image],
      {},
      SETUP_TIMEOUT_MS,
    );
    if (service.ready) await waitUntilReady(name, service);
  }
  return network;
};

const waitUntilReady = async (container: string, service: ServiceContainer) => {
  const seconds = service.readyTimeoutSeconds ?? 120;
  const deadline = Date.now() + seconds * 1000;
  for (;;)
    try {
      await exec("docker", ["exec", container, ...service.ready!], { timeout: 30_000 });
      return;
    } catch (error) {
      if (Date.now() > deadline)
        throw new Error(`service "${service.name}" was not ready after ${seconds}s: ${dockerFailure(error).message}`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
};

export const removeServices = async (id: string) => {
  const { stdout } = await exec("docker", ["ps", "-aq", "--filter", `label=${SERVICES_LABEL}=${safeId(id)}`]).catch(() => ({ stdout: "" }));
  const containers = stdout.split(/\s+/).filter(Boolean);
  // -v: database images declare volumes, which would otherwise pile up.
  if (containers.length) await exec("docker", ["rm", "-f", "-v", ...containers]).catch(() => undefined);
  await exec("docker", ["network", "rm", servicesNetwork(id)]).catch(() => undefined);
};

/** How a check did on the unmodified code, during setup. */
export interface BaselineResult {
  check: string;
  passed: boolean;
  output: string;
}

/**
 * Prepares the environment and returns the image every later command uses.
 * In one container with network (package registries) but never the GitHub
 * token, since this runs repository-controlled code:
 *
 * 1. the repository's setup command, if any;
 * 2. each check once, on the unmodified code. Tools fetch some things only
 *    when they really run (test-framework providers, plugins, modules), and
 *    the later checks have no network. The results are the baseline: how the
 *    code did before the agent changed anything.
 *
 * Tools install to different places (~/.m2, ~/.cache, /usr/local), so the
 * container is then snapshotted with `docker commit` instead of knowing any
 * of them; the workspace is a bind mount, so it is not in the snapshot.
 * What setup installed inside the workspace (node_modules, .venv, vendor)
 * is copied into the snapshot too, so verification can restore it exactly
 * (see prepareVerification). Whatever this created inside the workspace is
 * excluded from diffs.
 */
export const setupWorkspace = async (
  id: string,
  toolchain: Toolchain,
  checks: Array<{ name: string; command: string[] }>,
  options: {
    cacheFor?: string;
    setupTimeoutMs?: number;
    secrets?: Record<string, string>;
    /** For the baseline checks, as exec env: `docker commit` does not keep it. */
    testSecrets?: Record<string, string>;
    progress?: ProgressReporter;
    limits?: SandboxLimits | null;
    /** A setup command that fails keeps what it fetched and returns its failure, instead of throwing. */
    keepFailedSetup?: boolean;
    /** Run in place of the setup command, from the same cached environment, which it never replaces: approved dependency lines are one run's. */
    install?: string[];
  } = {},
) => {
  const baseline: BaselineResult[] = [];
  let setupOutputs: string[] = [];
  let setupFailure: string | undefined;
  const setup = options.install ?? toolchain.setup;
  if (!setup && !checks.length) {
    await ensureImage(toolchain.image, options.progress);
    return { image: toolchain.image, baseline, setupOutputs, cache: "none" as CacheUse };
  }

  await removeEnvironmentSnapshot(id);
  const cache =
    options.cacheFor && config.executionSnapshotMaxAgeHours
      ? environmentCacheImage(options.cacheFor, toolchain, checks)
      : undefined;
  const reuse = cache !== undefined && (await isFreshImage(cache, config.executionSnapshotMaxAgeHours));
  for (const image of [...(reuse ? [] : [toolchain.image]), ...(toolchain.services ?? []).map((service) => service.image)])
    await ensureImage(image, options.progress);
  const args = dockerArgs(workspacePath(id), true, false, ["sleep", "infinity"], {
    image: reuse ? cache : toolchain.image,
    env: toolchain.env,
    limits: options.limits,
  });
  // Same limits as every container, but long-lived so it can be committed.
  args.splice(args.indexOf("--rm"), 1, "-d", "--name", setupContainer(id));
  // Secrets go to the setup command only, as exec env, which `docker commit`
  // does not keep: the checks, the snapshot and the agent never have them.
  const run = (command: string[], secrets: Record<string, string> = {}, step?: Pick<Progress, "step" | "check">) =>
    execDocker(
      ["exec", ...Object.keys(secrets).flatMap((name) => ["-e", name]), setupContainer(id), ...command],
      secrets,
      options.setupTimeoutMs ?? SETUP_TIMEOUT_MS,
      step && options.progress && { ...step, report: options.progress, command },
    );
  try {
    try {
      const services = await startServices(id, toolchain, options.limits);
      await execDocker(args);
      // Setup keeps the bridge for package registries and joins the services' network too.
      if (services) await execDocker(["network", "connect", services, setupContainer(id)]);
    } catch (error) {
      throw new SetupFailedError((error as Error).message);
    }
    if (setup)
      try {
        await run(setup, options.secrets, { step: "setup" });
      } catch (error) {
        // The message is already masked with the setup secrets (execDocker).
        if (!options.keepFailedSetup) throw new SetupFailedError((error as Error).message);
        setupFailure = (error as Error).message.slice(-4000);
      }
    if (setup) {
      // A fresh clone has no untracked files: these all came from setup.
      setupOutputs = (await untrackedFiles(id, true, "all")).map((entry) => entry.replace(/\/$/, ""));
      // A reused snapshot holds an earlier run's copy; only this run's counts.
      await run(["rm", "-rf", SETUP_COPY_DIR]);
      if (setupOutputs.length)
        await run(["sh", "-c", COPY_ENTRIES, "sh", SANDBOX_ROOT, SETUP_COPY_DIR, ...setupOutputs]);
    }
    // The baseline runs offline like the sandbox and verification: a test that needs the network passed here and failed every verification (go-zero-2537, 3c8b7398).
    if (checks.length) await execDocker(["network", "disconnect", "bridge", setupContainer(id)]);
    for (const { name, command } of checks)
      try {
        const result = await run(command, options.testSecrets, { step: "baseline", check: name });
        const output = mask(`${result.stdout}\n${result.stderr}`, Object.values(options.testSecrets ?? {}));
        baseline.push({ check: name, passed: true, output: output.slice(-4000) });
      } catch (error) {
        // Both streams' ends (each already cut to 4000): cutting the whole kept only Jest's stdout coverage table (dayjs bd2a1554).
        baseline.push({ check: name, passed: false, output: (error as Error).message.slice(-10_000) });
      }
    await withImageLock(async () => {
      await execDocker([
        "commit",
        "--change",
        `LABEL ${CACHE_LABEL}=${cache ? cacheRepository(cache) : "none"}`,
        setupContainer(id),
        snapshotImage(id),
      ]);
      // Only a snapshot built from the plain image becomes the cache, so layers
      // never pile up across runs; a stale cache is rebuilt the same way.
      // A failed setup's environment serves this run only: as the cache it would start every later run half set up.
      if (cache && !reuse && !setupFailure && !options.install) await storeEnvironmentCache(snapshotImage(id), cache);
    });
  } finally {
    await exec("docker", ["rm", "-f", setupContainer(id)]).catch(() => undefined);
  }
  // A fresh clone has no untracked files, so everything here came from setup.
  await excludeFromDiffs(id, await untrackedFiles(id, true));
  return {
    image: snapshotImage(id),
    baseline,
    setupOutputs,
    cache: (cache ? (reuse ? "reused" : setupFailure || options.install ? "none" : "built") : "none") as CacheUse,
    ...(setupFailure !== undefined ? { setupFailure } : {}),
  };
};

/**
 * Environment snapshots are reused across runs of one repository, the way
 * Codex caches its containers: a run starts from the cached snapshot and
 * runs setup again with network, so dependency changes are still installed
 * but what is already there is not downloaded again. Nothing is chosen per
 * tool or language. The key is the environment (image, setup, env, checks),
 * so a changed or newly approved environment starts fresh. A snapshot holds
 * whatever the repository's setup ran, so it is never shared between
 * repositories.
 */
export type CacheUse = "none" | "built" | "reused";
const CACHE_LABEL = "agent.environment-cache";
const cacheRepository = (image: string) => image.split(":")[0];
// Bump when what a snapshot holds changes. 2: baseline offline; a v1 snapshot kept go's cached pass of a networked test (go-zero-2537, abe7e084).
const SNAPSHOT_FORMAT = 2;

export const environmentCacheImage = (
  scope: string,
  toolchain: Pick<Toolchain, "image" | "setup" | "env">,
  checks: Array<{ name: string; command: string[] }>,
) => {
  const key = crypto
    .createHash("sha256")
    .update(JSON.stringify([SNAPSHOT_FORMAT, toolchain.image, toolchain.setup, Object.entries(toolchain.env).sort(), checks]))
    .digest("hex")
    .slice(0, 32);
  return `agent-cache-${safeId(scope).toLowerCase()}:${key}`;
};

/** Whether an image was created less than maxAgeHours ago (false if it doesn't exist). */
export const isFresh = (created: string, maxAgeHours: number, now = Date.now()) => {
  const time = Date.parse(created);
  return Number.isFinite(time) && now - time < maxAgeHours * 3_600_000;
};
const isFreshImage = async (image: string, maxAgeHours: number) => {
  try {
    const { stdout } = await exec("docker", ["image", "inspect", "--format", "{{.Created}}", image]);
    return isFresh(stdout.trim(), maxAgeHours);
  } catch {
    return false;
  }
};

/** Tags the snapshot as the repository's cache and drops its older caches that nothing uses. Call it under withImageLock. */
const storeEnvironmentCache = async (snapshot: string, cache: string) => {
  await execDocker(["tag", snapshot, cache]);
  const { stdout } = await exec("docker", ["images", cacheRepository(cache), "--format", "{{.Repository}}:{{.Tag}}"]);
  for (const old of stdout.split("\n").map((line) => line.trim()).filter((line) => line && line !== cache))
    await exec("docker", ["rmi", old]).catch(() => undefined);
  // Replaced caches still used by a running execution's snapshot stay until it ends.
  // Removed by ID: on Docker's containerd store `image prune`, whatever its filter,
  // breaks another execution's `docker commit` that is in progress ("No such image").
  const { stdout: dangling } = await exec("docker", [
    "images", "-q", "--filter", "dangling=true", "--filter", `label=${CACHE_LABEL}=${cacheRepository(cache)}`,
  ]).catch(() => ({ stdout: "" }));
  for (const image of new Set(dangling.split("\n").map((line) => line.trim()).filter(Boolean)))
    await exec("docker", ["rmi", image]).catch(() => undefined);
};

// Inside the snapshot, outside the workspace: what setup installed there.
const SETUP_COPY_DIR = "/opt/agent-setup-output";
// sh -c COPY_ENTRIES sh <from> <to> <entry>...: replaces each entry under <to>
// with a full copy of it from <from>, keeping modes and links.
const COPY_ENTRIES =
  'from=$1; to=$2; shift 2; for e in "$@"; do rm -rf "$to/$e" && mkdir -p "$(dirname "$to/$e")" && cp -a "$from/$e" "$to/$e" || exit 1; done';

/** Copies the whole workspace and tags its environment under oldVersionId, and returns that image. */
export const copyWorkspace = async (id: string, image: string) => {
  const copy = oldVersionId(id);
  await removeWorkspace(copy);
  await copyBetween(id, copy, ["sh", "-c", "cp -a /from/. /to/"]);
  // Without a setup command or checks there is no snapshot, only the shared image.
  if (image !== snapshotImage(id)) return image;
  await withImageLock(() => execDocker(["tag", image, snapshotImage(copy)]));
  return snapshotImage(copy);
};

/** Copies files of one workspace over those of another. */
export const copyFiles = (from: string, to: string, files: string[]) =>
  copyBetween(from, to, ["sh", "-c", COPY_ENTRIES, "sh", "/from", "/to", ...files]);

/** In a container, which can read and write what other containers wrote as root. */
const copyBetween = async (from: string, to: string, command: string[]) => {
  const target = await createWorkspace(to);
  await execDocker(["run", "--rm", "--network", "none", "-v", `${workspacePath(from)}:/from:ro`, "-v", `${target}:/to`, GIT_IMAGE, ...command], {}, SETUP_TIMEOUT_MS);
};

/**
 * Makes the workspace hold only the change before the checks that judge it.
 * Anything the agent or a check left that the diff doesn't show (ignored or
 * excluded files: a conftest.py hidden from git, edited dependencies, build
 * output) is deleted, and what setup installed is restored from the copy in
 * the snapshot. So checks see exactly the base commit, the setup, and the
 * diff that is reviewed and published.
 */
export const prepareVerification = async (id: string, image: string, setupOutputs: string[]) => {
  const isSetupOutput = (entry: string) =>
    setupOutputs.some((output) => entry === output || entry.startsWith(`${output}/`));
  const leftovers = (await untrackedFiles(id, true, "ignored"))
    .map((entry) => entry.replace(/\/$/, ""))
    .filter((entry) => !isSetupOutput(entry));
  if (leftovers.length) await runDocker(id, ["rm", "-rf", "--", ...leftovers]);
  if (setupOutputs.length)
    await execDocker(
      dockerArgs(workspacePath(id), false, false, ["sh", "-c", COPY_ENTRIES, "sh", SETUP_COPY_DIR, SANDBOX_ROOT, ...setupOutputs], {
        image,
      }),
      {},
      SETUP_TIMEOUT_MS,
    );
  await removeStaleCopies(id);
};

/**
 * Deletes, from ignored files (build output, what setup made), exact copies of the files the change
 * deletes: a build adds and updates its output but never removes it, so a renamed resource or
 * migration stayed on the path, unlike in a clean build (row 109: dynamic-csv #40, fd068101 renamed
 * V3__*.sql to V101 and its test found target/classes/.../V3__*.sql in all 3 verifications).
 * A copy has the same bytes and ends with the deleted file's directory and name.
 */
// shortcut: output that is not a copy (a compiled class of a deleted source) stays; that needs the toolchain to name its build output.
export const removeStaleCopies = async (id: string) => {
  const deleted = (await changes(id)).filter((change) => change.status === "D").map((change) => change.file);
  if (!deleted.length) return [];
  const ignored = (await untrackedFiles(id, true, "ignored")).map((entry) => entry.replace(/\/$/, ""));
  if (!ignored.length) return [];
  // "<mode> blob <sha> <size>\t<path>" for each deleted file, as it is at the checked-out commit.
  const originals = (await runDocker(id, [...SAFE_GIT_ARGS, "ls-tree", "-l", "-z", "HEAD", "--", ...deleted])).stdout
    .split("\0")
    .map((line) => /^\d+ blob ([0-9a-f]+) +(\d+)\t(.+)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map(([, blob, size, file]) => ({ blob, size: Number(size), tail: file.split("/").slice(-2).join("/") }));
  if (!originals.length) return [];
  const names = [...new Set(originals.map((original) => path.posix.basename(original.tail)))];
  const nameTests = names.flatMap((name, i) => [...(i ? ["-o"] : []), "-name", name.replace(/[[\]*?\\]/g, "\\$&")]);
  // An unreadable directory in the output must not fail the checks: find's exit code is ignored.
  const found = (await runDocker(id, ["sh", "-c", 'find "$@" 2>/dev/null; exit 0', "sh", ...ignored, "-type", "f", "(", ...nameTests, ")", "-printf", "%s %p\\0"])).stdout
    .split("\0")
    .map((line) => /^(\d+) (.+)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map(([, size, file]) => ({ size: Number(size), file }));
  const candidates = found.filter(({ size, file }) =>
    originals.some((original) => original.size === size && (file === original.tail || file.endsWith(`/${original.tail}`))),
  );
  if (!candidates.length) return [];
  const hashes = (await runDocker(id, [...SAFE_GIT_ARGS, "hash-object", "--no-filters", "--", ...candidates.map((candidate) => candidate.file)])).stdout.split("\n");
  const stale = candidates.filter((candidate, i) => originals.some((original) => original.blob === hashes[i] && candidate.file.endsWith(original.tail)));
  if (stale.length) await runDocker(id, ["rm", "-f", "--", ...stale.map((candidate) => candidate.file)]);
  return stale.map((candidate) => candidate.file);
};
/**
 * Commands that return a clone to its checked-out commit: tracked changes,
 * intent-to-add entries and new files are dropped. Ignored files (what
 * setup installed, tool caches) are kept so retries don't set up again.
 */
export const WORKSPACE_RESET_COMMANDS = [
  [...SAFE_GIT_ARGS, "reset", "--hard", "--quiet"],
  [...SAFE_GIT_ARGS, "clean", "-fd", "--quiet"],
];
/**
 * Gives workspace paths back to this process's user. Our containers write as root, so on a
 * Linux host not running as root a file git rewrote (a reset between attempts) could not be
 * edited: every second attempt lost its source change in the pipeline CI job (2026-11-28).
 * Returns false when there is nothing to give back (running as root, or no POSIX users).
 */
export const reclaimPaths = async (id: string, paths: string[]) => {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!uid || gid === undefined || !paths.length) return false;
  await runDocker(id, ["chown", `${uid}:${gid}`, "--", ...paths.map((file) => path.posix.join(SANDBOX_ROOT, file))]);
  return true;
};
export const resetWorkspace = async (id: string) => {
  for (const command of WORKSPACE_RESET_COMMANDS) await runDocker(id, command);
};
/**
 * Returns the workspace to a fresh clone: no changes, no untracked or ignored
 * files and no diff exclusions, so another environment can be set up in it.
 */
export const restoreClone = async (id: string) => {
  await removeEnvironmentSnapshot(id);
  await runDocker(id, [...SAFE_GIT_ARGS, "reset", "--hard", "--quiet"]);
  await runDocker(id, [...SAFE_GIT_ARGS, "clean", "-ffdx", "--quiet"]);
  await fs.writeFile(path.join(workspacePath(id), ".git", "info", "exclude"), "");
};
/** Moves the workspace to another commit of its clone, keeping untracked and ignored files (what setup made). */
// shortcut: submodules stay at the first commit's revisions; update them here if a project's setup depends on them.
export const checkoutCommit = async (id: string, sha: string) => {
  assertSafeRepo(sha);
  await runDocker(id, [...SAFE_GIT_ARGS, "checkout", "-f", "--quiet", sha]);
};
/** Up to `count` commits before `sha` on its first-parent line (a branch's own merges), newest first. */
export const firstParents = async (id: string, sha: string, count: number) => {
  assertSafeRepo(sha);
  if (count <= 0) return [];
  return (await runDocker(id, [...SAFE_GIT_ARGS, "rev-list", "--first-parent", "--skip=1", "-n", String(count), sha])).stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
};
// --ignore-removal: a plain `add -N .` stages deletions, so no diff, review or PR showed a deleted file (row 110, dynamic-csv #40).
/** Makes the index the checked-out commit plus the files that are new now, so a diff against it is the whole change. */
const markNewFiles = async (id: string) => {
  // Reset first: a marked file removed later stayed in the index and showed as deleted (row 119), and what the agent staged was hidden.
  await runDocker(id, [...SAFE_GIT_ARGS, "reset", "--quiet"]);
  await runDocker(id, [...SAFE_GIT_ARGS, "add", "-N", "--ignore-removal", "."]);
};
/** The whole change; `from` counts what was committed since that commit too (the approved dependency lines). */
export const gitDiff = async (id: string, from?: string) => {
  if (from) assertSafeRepo(from);
  await markNewFiles(id);
  return (
    await runDocker(id, [
      ...SAFE_GIT_ARGS,
      "diff",
      "--binary",
      // A rename as a deletion and an addition, as changes() lists it: nothing here parses "rename from".
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      ...(from ? [from] : []),
    ])
  ).stdout;
};

/**
 * Commits what installing approved dependency lines changed, in this clone only. From then on it is the
 * code the agent starts from: its edits are compared with it, a retry returns to it, and it is out of the
 * agent's diff, while the published diff is taken from the run's own commit.
 * Only files `mayChange` accepts are committed; the rest the install touched is named in `leftOut`.
 * `before` and `after` are what the plain setup and the install made: a file only the install made is
 * part of the change (a first lockfile). Returns undefined when nothing it may commit changed.
 */
export const commitDependencies = async (id: string, mayChange: (file: string) => boolean, before: string[], after: string[]) => {
  const madeBy = (outputs: string[], file: string) => outputs.some((output) => file === output || file.startsWith(`${output}/`));
  const gitDir = path.join(workspacePath(id), ".git");
  const excludeFile = path.join(gitDir, "info", "exclude");
  const excluded = await fs.readFile(excludeFile, "utf8");
  // Setup hid what it made from diffs; only the project's own ignore rules count here.
  await fs.writeFile(excludeFile, "", "utf8");
  let leftOut: string[];
  try {
    const modified = (await runDocker(id, [...SAFE_GIT_ARGS, "diff", "--name-only", "-z", "--no-ext-diff"])).stdout.split("\0").filter(Boolean);
    const made = (await untrackedFiles(id)).filter((file) => madeBy(after, file) && !madeBy(before, file));
    const taken = [...modified, ...made].filter(mayChange);
    leftOut = [...modified, ...made].filter((file) => !mayChange(file));
    if (!taken.length) return undefined;
    await fs.writeFile(path.join(gitDir, "tickwright-paths"), taken.join("\0"), "utf8");
    await runDocker(id, ["git", "--literal-pathspecs", ...SAFE_GIT_ARGS.slice(1), "add", "--pathspec-from-file=.git/tickwright-paths", "--pathspec-file-nul"]);
    await fs.rm(path.join(gitDir, "tickwright-paths"), { force: true });
    await runDocker(id, [...SAFE_GIT_ARGS, "-c", "user.name=Tickwright", "-c", "user.email=tickwright@localhost", "commit", "--quiet", "--no-verify", "-m", "Approved dependency changes"]);
  } finally {
    await fs.writeFile(excludeFile, excluded, "utf8");
  }
  await resetWorkspace(id);
  const files = (await runDocker(id, [...SAFE_GIT_ARGS, "diff", "--numstat", "--no-renames", "-z", "--no-ext-diff", "HEAD~1", "HEAD"])).stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const [added, removed, ...file] = entry.split("\t");
      // Git gives "-" for a binary file.
      return { file: file.join("\t"), added: Number(added) || 0, removed: Number(removed) || 0 };
    });
  return { files, leftOut };
};
export const changedFiles = async (id: string) =>
  (await changes(id)).map((change) => change.file);

/** A `git diff` split per file, each with the path it has after the change. */
export const splitDiff = (diff: string) =>
  diff
    .split(/^(?=diff --git )/m)
    .filter((part) => part.startsWith("diff --git "))
    .map((text) => ({ file: /^diff --git a\/.+ b\/(.+)$/m.exec(text)?.[1] ?? "", text }));

const setAside = (id: string) => {
  const git = path.join(workspacePath(id), ".git");
  return {
    full: path.join(git, "tickwright-full.diff"),
    partial: path.join(git, "tickwright-partial.diff"),
    excluded: path.join(git, "tickwright-exclude"),
    excludeFile: path.join(git, "info", "exclude"),
  };
};

/** What was put back is not the change that was set aside, so it may not be reviewed or published. */
export class ChangeNotRestoredError extends Error {}

/**
 * Puts back the change `withPartialChange` set aside, if one is: after its work, and before a run resumes,
 * since a server that stopped in between left only part of the change, or a spoiled test, in the workspace.
 */
export const restoreSetAside = async (id: string) => {
  const saved = setAside(id);
  const full = await fs.readFile(saved.full, "utf8").catch(() => undefined);
  if (full === undefined) return;
  await fs.mkdir(path.dirname(saved.excludeFile), { recursive: true });
  await fs.copyFile(saved.excluded, saved.excludeFile);
  await resetWorkspace(id);
  if (full) await runDocker(id, [...SAFE_GIT_ARGS, "apply", "--binary", ".git/tickwright-full.diff"]);
  if ((await gitDiff(id)) !== full) throw new ChangeNotRestoredError("The change did not come back exactly; nothing from this workspace may be published");
  for (const file of [saved.full, saved.partial, saved.excluded]) await fs.rm(file, { force: true });
};

/** A change as it was checked: its diff, and what checks had hidden from diffs by then. */
export interface SavedChange {
  diff: string;
  excluded: string;
}

export const saveChange = async (id: string): Promise<SavedChange> => ({
  diff: await gitDiff(id),
  excluded: await fs.readFile(setAside(id).excludeFile, "utf8").catch(() => ""),
});

/** Replaces what the workspace holds with a saved change; throws ChangeNotRestoredError if it is not that change byte for byte. */
export const putChangeBack = async (id: string, change: SavedChange) => {
  const saved = setAside(id);
  await fs.writeFile(saved.excluded, change.excluded, "utf8");
  await fs.writeFile(saved.full, change.diff, "utf8");
  await restoreSetAside(id);
};

/**
 * Runs `work` on the checked-out commit with only the files `keep` accepts
 * of the change applied, then puts the whole change back, and throws if it
 * did not come back byte for byte: what is reviewed and published must be
 * the change that was verified. The diffs wait under .git, outside the change.
 */
export const withPartialChange = async <T>(id: string, keep: (file: string) => boolean, work: () => Promise<T>) => {
  const full = await gitDiff(id);
  const partial = splitDiff(full).filter((part) => keep(part.file)).map((part) => part.text).join("");
  const saved = setAside(id);
  await fs.writeFile(saved.partial, partial, "utf8");
  // A check run in between hides what it writes from diffs (keepOutputOutOfDiffs). Were a file of the change among
  // them (a cache the agent's own command left), it could be neither cleaned nor put back.
  await fs.writeFile(saved.excluded, await fs.readFile(saved.excludeFile, "utf8").catch(() => ""), "utf8");
  // Under its own name only once whole: it is what says that a change is set aside.
  await fs.writeFile(`${saved.full}.new`, full, "utf8");
  await fs.rename(`${saved.full}.new`, saved.full);
  const restore = () => restoreSetAside(id);
  let result: T;
  try {
    await resetWorkspace(id);
    if (partial) await runDocker(id, [...SAFE_GIT_ARGS, "apply", "--binary", ".git/tickwright-partial.diff"]);
    result = await work();
  } catch (error) {
    await restore();
    throw error;
  }
  await restore();
  return result;
};

/** A changed file and how: A added, M modified, D deleted, T type changed. */
export interface FileChange {
  status: string;
  file: string;
}

/** The change as the diff shows it; renames appear as a deletion and an addition. */
export const changes = async (id: string): Promise<FileChange[]> => {
  await markNewFiles(id);
  const fields = (
    await runDocker(id, [...SAFE_GIT_ARGS, "diff", "--name-status", "--no-renames", "-z", "--no-ext-diff"])
  ).stdout
    .split("\0")
    .filter(Boolean);
  const result: FileChange[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2)
    result.push({ status: fields[index], file: fields[index + 1] });
  return result;
};

/** A tracked file's content at the checked-out commit. */
/** The [first, last] lines of a `git diff -U0`'s old side; an insertion after line n touches n and n + 1. */
export const parseChangedLines = (diff: string): Array<[number, number]> =>
  [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)].map(([, start, count]) => {
    const first = Number(start);
    return count === "0" ? [first, first + 1] : [first, first + Number(count ?? 1) - 1];
  });

/** The lines of `file` at the checked-out commit that the working tree's change rewrites. */
export const zeroContextDiff = async (id: string, file: string) =>
  (await runDocker(id, [...SAFE_GIT_ARGS, "diff", "-U0", "--no-ext-diff", "--", file])).stdout;

export const changedLines = async (id: string, file: string) => parseChangedLines(await zeroContextDiff(id, file));

/**
 * `base` with only the lines a `git diff -U0` changes or removes; what was purely added is left out.
 * One hunk can hold both, as a new test goes right after a changed line: as many new lines as it takes out are its replacement.
 */
export const withoutAddedHunks = (base: string, diff: string) => {
  const lines = base.split("\n");
  // From the last hunk up, so the line numbers of the ones before it still hold.
  for (const hunk of diff.split(/^(?=@@ )/m).filter((part) => part.startsWith("@@ ")).reverse()) {
    const [, start, count = "1"] = /^@@ -(\d+)(?:,(\d+))? /.exec(hunk) ?? [];
    if (!start || count === "0") continue;
    const put = hunk.split("\n").filter((line) => line.startsWith("+")).map((line) => line.slice(1)).slice(0, Number(count));
    lines.splice(Number(start) - 1, Number(count), ...put);
  }
  return lines.join("\n");
};

export const baseFileContent = async (id: string, file: string, commit = "HEAD") =>
  (await runDocker(id, [...SAFE_GIT_ARGS, "show", `${commit}:${file}`])).stdout;

/** Those of `lines` that no file of the checked-out commit has. */
export const linesNotInBase = async (id: string, lines: string[]) => {
  if (!lines.length) return [];
  const script = `for line in "$@"; do ${SAFE_GIT} grep -qF -e "$line" HEAD || printf '%s\\0' "$line"; done`;
  // Past what one command line takes, a line counts as new: the approver is told too much, never too little.
  const asked = lines.slice(0, 100);
  return [...(await runDocker(id, ["sh", "-c", script, "sh", ...asked])).stdout.split("\0").filter(Boolean), ...lines.slice(100)];
};

/** Files the checked-out commit changed since `commit`, as committed (the working tree is not read). */
export const committedChangesSince = async (id: string, commit: string): Promise<FileChange[]> => {
  const fields = (await runDocker(id, [...SAFE_GIT_ARGS, "diff", "--name-status", "--no-renames", "-z", "--no-ext-diff", commit, "HEAD"])).stdout
    .split("\0")
    .filter(Boolean);
  const result: FileChange[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) result.push({ status: fields[index], file: fields[index + 1] });
  return result;
};

/** Files in the checked-out commit, whatever the index or working tree hold now. */
export const trackedFiles = async (id: string, commit = "HEAD") =>
  (await runDocker(id, [...SAFE_GIT_ARGS, "ls-tree", "-r", "-z", "--name-only", commit])).stdout
    .split("\0")
    .filter(Boolean);

/**
 * Publishes an approved diff from a fresh clone. The verification workspace
 * ran untrusted code, so nothing from it (hooks, config, untracked files)
 * is trusted; only the reviewed patch is applied and pushed.
 */
export const publishApprovedDiff = async (input: {
  executionId: string;
  diff: string;
  /** The commit message; written to a file, never put on the command line. */
  message: string;
  branch: string;
  baseSha: string;
  remote: GitRemote;
  token: string;
  /** A follow-up round adds a commit to a branch people review, so it never replaces what is there. */
  followUp?: boolean;
}) => {
  assertSafeRepo(input.baseSha);
  const env = gitRemoteEnv(input.remote);
  if (!/^[a-zA-Z0-9_./-]+$/.test(input.branch))
    throw new Error("Unsafe Git identifier");
  await ensureImage(GIT_IMAGE);
  const publishId = `${input.executionId}-publish`;
  await removeWorkspace(publishId);
  const root = await createWorkspace(publishId);
  await fs.writeFile(path.join(root, "changes.diff"), input.diff, "utf8");
  await fs.writeFile(path.join(root, "commit-message.txt"), input.message, "utf8");
  const script = [
    `mkdir repo && cd repo`,
    `${AUTH_GIT} clone "$GIT_REMOTE" .`,
    `${SAFE_GIT} checkout ${input.baseSha}`,
    `${SAFE_GIT} checkout -b '${input.branch}'`,
    `${SAFE_GIT} apply --index --binary ../changes.diff`,
    // The ticket's title, not a fixed "bug fix": tickets are any kind of change.
    `${SAFE_GIT} -c user.name='Tickwright' -c user.email='tickwright@localhost' commit --no-verify --cleanup=verbatim -F ../commit-message.txt`,
    // Force is safe for a first change: the branch is owned by this execution, and a retry after
    // a partial publish must be able to replace its own earlier push. A follow-up only fast-forwards.
    `${AUTH_GIT} push --no-verify${input.followUp ? "" : " --force"} origin 'HEAD:refs/heads/${input.branch}'`,
  ].join(" && ");
  try {
    await execDocker(
      dockerArgs(root, true, true, ["sh", "-c", script], { env }),
      { GIT_TOKEN: input.token },
    );
  } finally {
    await removeWorkspace(publishId);
  }
};
export interface CheckResult {
  script: string;
  passed: boolean;
  output: string;
  /** Configured, but the toolchain has no command for it. */
  unavailable?: true;
  /** Failed on the unmodified code too, so its failure does not block the change. */
  failingBefore?: true;
  /** Failed, then passed when run again: it does not block, and the approver is told. */
  flaky?: true;
}

/**
 * Runs the toolchain's checks in its image, without internet (only its services), stopping at
 * the first failure. A check in `failingBefore` failed on the unmodified
 * code, so failing again doesn't block: established agents report a test
 * that was already broken instead of refusing the change, and a person
 * decides. It is recorded, and the next check still runs. A configured check that doesn't exist is recorded as
 * unavailable and does not fail the verification: it says nothing about
 * the change. Any other check that fails is run once more: passing then, it
 * is recorded as flaky and does not block, since a random failure would
 * otherwise read as a bad change; failing again, it blocks.
 */
export const verifyWorkspace = async (
  id: string,
  toolchain: Toolchain,
  // An optional check is evidence only: failing it is reported, never fails verification (row 113).
  checks: { run: Array<{ name: string; command: string[]; optional?: boolean }>; unavailable: string[] },
  failingBefore: string[] = [],
  report?: ProgressReporter,
  limits?: SandboxLimits | null,
  secrets: Record<string, string> = {},
  // Every check runs even after one fails: one call for all of a round's finding tests (row 86).
  keepGoing = false,
) => {
  const results: CheckResult[] = checks.unavailable.map((script) => ({
    script,
    passed: true,
    unavailable: true,
    output: `No "${script}" check is configured for this repository.`,
  }));
  let failed = false;
  const services = checks.run.length ? await startServices(id, toolchain, limits) : undefined;
  const run = async (name: string, command: string[]) => {
    const result = await keepOutputOutOfDiffs(id, () =>
      execDocker(
        dockerArgs(workspacePath(id), false, false, command, {
          image: toolchain.image,
          env: toolchain.env,
          services,
          limits,
          secretNames: Object.keys(secrets),
        }),
        secrets,
        limits?.checkTimeoutSeconds ? limits.checkTimeoutSeconds * 1000 : undefined,
        report && { report, step: "check", check: name, command },
      ),
    );
    return mask(`${result.stdout}\n${result.stderr}`, Object.values(secrets)).slice(-100_000);
  };
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  // The whole output of the check that blocked the change, for the attempt's artifacts (row 87).
  let failure: { script: string; output: string } | undefined;
  for (const { name, command, optional } of checks.run)
    try {
      results.push({ script: name, passed: true, output: await run(name, command) });
    } catch (error) {
      const output = message(error);
      if (failingBefore.includes(name)) {
        results.push({ script: name, passed: false, failingBefore: true, output });
        continue;
      }
      if (optional) {
        results.push({ script: name, passed: false, output });
        continue;
      }
      try {
        const again = await run(name, command);
        results.push({ script: name, passed: true, flaky: true, output: `First run failed:\n${output.slice(-50_000)}\n\nSecond run passed:\n${again}` });
      } catch (retryError) {
        results.push({ script: name, passed: false, output: message(retryError) });
        failure = { script: name, output: retryError instanceof DockerRunError ? retryError.output : message(retryError) };
        failed = true;
        if (!keepGoing) break;
      }
    }
  return { passed: !failed, checksRun: checks.run.length, results, ...(failure ? { failure } : {}) };
};
/** The reviewer's unresolved objections to a change, for whoever decides on it; "" when there are none. */
export const describeReviewObjections = (verification: unknown) => {
  const { reviewObjections, unfinished } = (verification ?? {}) as { reviewObjections?: string[]; unfinished?: string };
  if (!reviewObjections?.length) return "";
  return [
    `**The reviewer objected to this change.** ${unfinished ?? "The checks pass, but the reviewer still objects, and the agent will not try again."} Check these points before approving:`,
    ...reviewObjections.map((objection) => `- ${objection.replace(/\s+/g, " ").trim()}`),
  ].join("\n");
};

/** Checks that failed before the change and still fail, for whoever decides on it; "" when there are none. */
export const describeFailingBefore = (verification: unknown) => {
  const { results } = (verification ?? {}) as { results?: CheckResult[] };
  const names = (results ?? []).filter((result) => result.failingBefore).map((result) => result.script);
  if (!names.length) return "";
  return `**Already failing before this change:** ${names.join(", ")}. ${names.length > 1 ? "They" : "It"} failed on the unmodified code too, so ${names.length > 1 ? "they" : "it"} could not show whether this change breaks something ${names.length > 1 ? "they cover" : "it covers"}. Check the output before approving.`;
};

/** Checks that failed once and passed when run again, for whoever decides on it; "" when there are none. */
export const describeFlaky = (verification: unknown) => {
  const { results } = (verification ?? {}) as { results?: CheckResult[] };
  const names = (results ?? []).filter((result) => result.flaky).map((result) => result.script);
  if (!names.length) return "";
  return `**Failed once, then passed:** ${names.join(", ")}. ${names.length > 1 ? "These checks" : "This check"} passed on the unmodified code and passed again on a second run, so the failure looks random. Check it isn't something this change made intermittent (timing, order, shared state) before approving.`;
};

/** What verification found about the tests of today's behaviour: shown on the old code and the new, or why not. */
export interface RecordedProof {
  files: string[];
  commands: string[];
  proven: boolean;
  why?: string;
  /** Files that lost lines since they were recorded; the recorded copy was run, and the person compares. */
  altered?: string[];
  /** Recorded commands that failed on the old code, where another run showed the same files. */
  ignored?: string[];
}

/** For the reviewer and the person: what the tests of today's behaviour showed. */
export const describeRecordedTests = (verification: unknown) => {
  const { recordedTests: proof } = (verification ?? {}) as { recordedTests?: RecordedProof };
  if (!proof) return "";
  const ignored = proof.ignored?.length ?? 0;
  const uncounted = ignored ? ` ${ignored} other recorded command${ignored > 1 ? "s" : ""} failed on the old code in a new container and ${ignored > 1 ? "were" : "was"} not counted: ${proof.ignored!.join(", ")}.` : "";
  const note = proof.altered?.length
    ? ` Lines of ${proof.altered.join(", ")} were changed after it first passed (a formatter does this too), so this extra run used the copy from then; the checks ran the file as it is in this change. Compare the two if the test may have become weaker.`
    : "";
  return (proof.proven
    ? `**Tests of what must stay the same:** the tests in ${proof.files.join(", ")}, as they were just before the code changed, passed on the old code and pass with the change. This was an extra run: the checks ran on the whole change, with every test file in it, the ones added later too.`
    : `**Not shown that results stay the same:** the tests in ${proof.files.join(", ")} were meant to show it, but ${proof.why}. Check by hand what must not change.`) + uncounted + note;
};

/** What a verification proved, for the PR body: which checks passed, which already failed, and which did not exist. */
export const describeVerification = (verification: unknown) => {
  const { checksRun, results } = (verification ?? {}) as {
    checksRun?: number;
    results?: CheckResult[];
  };
  const ran = (results ?? []).filter((result) => !result.unavailable).map((result) => result.script);
  // An optional agent test that failed (row 113) is neither passed nor failing before.
  const passed = (results ?? []).filter((result) => !result.unavailable && result.passed).map((result) => result.script);
  const unavailable = (results ?? []).filter((result) => result.unavailable).map((result) => result.script);
  const { unmet = [] } = (verification ?? {}) as { unmet?: string[] };
  const objections = describeReviewObjections(verification);
  const failing = describeFailingBefore(verification);
  const flaky = describeFlaky(verification);
  // Artifacts from before toolchains have results but no checksRun.
  const lines = [
    ...(unmet.length ? [["**This does not meet everything the ticket asks:**", ...unmet.map((gap) => `- ${gap}`)].join("\n"), ""] : []),
    ...(objections ? [objections, ""] : []),
    !(checksRun ?? ran.length)
      ? "**Unverified:** no checks are available for this repository, so nothing was run against this change."
      : passed.length
        ? `Checks passed: ${passed.join(", ")}.`
        : "No check passed.",
    ...(failing ? [failing] : []),
    ...(flaky ? [flaky] : []),
  ];
  const { testCoverage: coverage } = (verification ?? {}) as { testCoverage?: TestCoverage };
  // Unverified already says nothing was run.
  const coverageNote = checksRun ?? ran.length ? describeTestCoverage(coverage) : "";
  if (coverageNote) lines.push(coverageNote);
  const recordedNote = describeRecordedTests(verification);
  if (recordedNote) lines.push(recordedNote);
  const { approverNotes = [] } = (verification ?? {}) as { approverNotes?: string[] };
  if (approverNotes.length) lines.push(["**Check before approving:**", ...approverNotes.map((note) => `- ${note}`)].join("\n"));
  if (unavailable.length) lines.push(`Not available in this repository: ${unavailable.join(", ")}.`);
  const { changedTests = [], unprovenTests = [] } = (verification ?? {}) as { changedTests?: { file: string; line: number }[]; unprovenTests?: string[] };
  if (changedTests.length) {
    const files = [...new Set(changedTests.map((change) => change.file))];
    lines.push(
      `**Existing tests changed, as approved in the plan:** ${files.map((file) => `${file} (line ${changedTests.filter((change) => change.file === file).map((change) => change.line).join(", ")})`).join(", ")}.`,
    );
  }
  if (unprovenTests.length) lines.push(`**Not shown to test the new behaviour:** ${unprovenTests.join(", ")}. No check was seen to fail on the old code with the new test, so it may check less than before; read these changes closely.`);
  const { environmentProposal: proposal } = (verification ?? {}) as {
    environmentProposal?: { repositoryId: string; hash: string; checks: Record<string, string[]>; unconfirmed?: true };
  };
  if (proposal)
    lines.push(
      "",
      "**These checks were proposed by the agent from the project's files and are not approved yet:**",
      // No run sets `unconfirmed` since 2026-11-19 (limitation 60); diffs stored before that may still carry it.
      ...(proposal.unconfirmed
        ? ["They ran but failed on the unmodified code, and the agent could not confirm the failures are the project's own rather than the environment's, so a check that failed before proves nothing about this change."]
        : []),
      ...Object.entries(proposal.checks).map(([name, command]) => `- ${name}: \`${commandText(command)}\``),
      `Approve them once and every later run uses them as fixed checks: \`POST /api/repositories/${proposal.repositoryId}/environment/approve\` with \`{ "proposalHash": "${proposal.hash}" }\`.`,
    );
  return lines.join("\n");
};

/**
 * Long-lived sandbox for one run: started once, then each command is a
 * `docker exec`, instead of a new container per command. Same limits as
 * every other workspace container; no internet, only the run's services.
 */
const sandboxName = (id: string) => `agent-sandbox-${safeId(id)}`;

export const startSandbox = async (
  id: string,
  toolchain: Toolchain,
  limits?: SandboxLimits | null,
  secrets: Record<string, string> = {},
) => {
  // A crashed earlier attempt may have left one behind.
  await stopSandbox(id);
  const services = await startServices(id, toolchain, limits);
  await execDocker([
    "run",
    "-d",
    "--name",
    sandboxName(id),
    ...limitArgs(limits),
    "--network",
    services ?? "none",
    // `docker exec` inherits these, so every command sees the toolchain's caches and the test secrets.
    ...envArgs(toolchain.env),
    ...Object.keys(secrets).flatMap((name) => ["-e", name]),
    ...TRUST_WORKSPACE,
    ...workspaceMounts(workspacePath(id), false),
    "-w",
    SANDBOX_ROOT,
    toolchain.image,
    "sleep",
    "infinity",
  ], secrets);
};

export const stopSandbox = async (id: string) => {
  try {
    await exec("docker", ["rm", "-f", sandboxName(id)], { timeout: 60_000 });
  } catch {
    // Not running: nothing to stop.
  }
};

export interface SandboxResult {
  exitCode: number;
  timedOut: boolean;
  output: string;
}

/** Whether the sandbox's image lacks git: 3 in 10 attempts tried it, and it is only there when the image has it. */
export const gitIsMissing = async (id: string) => {
  const found = await execInSandbox(id, ["sh", "-c", "command -v git"], 30_000);
  return found.exitCode !== 0 && !found.timedOut;
};

/**
 * Runs a command in the run's sandbox. A non-zero exit is a result, not an
 * error (a failing test is information for the agent). The time limit is
 * enforced inside the container, so a runaway process is killed there
 * instead of only detaching the host-side client.
 */
export const execInSandbox = async (
  id: string,
  command: string[],
  timeoutMs: number,
  /** Values masked in the output (the run's test secrets). */
  secrets: string[] = [],
): Promise<SandboxResult> => {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  try {
    const result = await exec(
      "docker",
      ["exec", sandboxName(id), "timeout", "-s", "KILL", String(seconds), ...command],
      { timeout: timeoutMs + 30_000, maxBuffer: 5_000_000 },
    );
    return { exitCode: 0, timedOut: false, output: mask(`${result.stdout}\n${result.stderr}`, secrets) };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: string; stderr?: string; killed?: boolean };
    // Docker itself failed (no daemon, container gone): not the command's result.
    if (
      typeof failure.code !== "number" ||
      /Error response from daemon|Cannot connect to the Docker daemon/.test(failure.stderr ?? "")
    )
      throw dockerFailure(error);
    return {
      exitCode: failure.code,
      // `timeout -s KILL` exits 137 when it had to kill the command.
      timedOut: failure.code === 137 || failure.killed === true,
      output: mask(`${failure.stdout ?? ""}\n${failure.stderr ?? ""}`, secrets),
    };
  }
};
