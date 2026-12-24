# Repository environment

There is no list of supported languages: any language, framework or platform works, the way it does for GitHub Copilot's coding agent or OpenAI Codex. Each repository has an environment (an image, a setup command and named checks), taken in this order:

1. **The repository's configuration** (`verificationConfig.toolchain`, set with `POST` or `PATCH /api/repositories`).
2. **The project's own devcontainer** (`.devcontainer/devcontainer.json` or `.devcontainer.json`): its `image`, `containerEnv`/`remoteEnv`, and its `onCreateCommand`, `updateContentCommand` and `postCreateCommand` as setup. A devcontainer that builds a Dockerfile, uses Docker Compose or adds features runs in the image the official Dev Container CLI builds from it (before setup, with network and without credentials); the other Compose services start beside the run as its `services`. A build that would read files outside the repository is refused and reported.
3. **The default image**, `EXECUTION_DEFAULT_IMAGE` (`mcr.microsoft.com/devcontainers/universal:6.1.12`, GitHub Codespaces' default, Ubuntu 24.04 with the common languages installed: Java, Maven, Gradle, Python, Node, Go, .NET, PHP, Ruby). Pinned by digest; about 15 GB on disk, downloaded once per server. It has no Rust toolchain: a Rust repository needs its own image.

We never write an environment into the user's project. What was used, and why, is recorded as a `GRAPH_TOOLCHAIN_RESOLVED` event.

**Discovery, approved once.** A repository needs no configuration to start. When it has no configured checks, the agent reads what the project says about itself (README, contributing and agent instruction files, CI configuration, build and dependency files) and proposes a setup command, the checks and, when they need them, environment variables (setup and the checks are separate commands, so a variable they all need, such as which installed runtime to use, goes in the toolchain's `env`). The image is not its choice: it is the devcontainer's or the configuration's, else the default universal image, which already has the common runtimes and build tools; setup installs whatever else the project needs, as Copilot's coding agent and Codex do. A proposal that already failed is never tried again. The proposal is proved by running setup and the checks on the unmodified code; a setup that fails, or a check that can't run, goes back to the agent with its output to revise (up to `EXECUTION_DISCOVERY_MAX_ATTEMPTS`, default 3; `0` turns discovery off). A check that runs but fails on the project's own tests still proves the environment. The run then uses it, and its draft PR says the checks were proposed by the agent and not approved yet. The proposal is stored on the repository (`environmentProposal`), and later runs prove it again instead of asking the model. A person approves it once:

```http
POST /api/repositories/:id/environment/approve
{ "proposalHash": "<environmentProposal.hash>" }
```

It then becomes the repository's `verificationConfig.toolchain`, and every later run uses its checks as fixed checks. If no proposal works, the run uses the default image with no checks and its PR is marked **Unverified**. Each discovery is recorded as a `GRAPH_ENVIRONMENT_DISCOVERED` event with every proposal tried and how it did.

```json
{
  "scripts": ["test"],
  "toolchain": {
    "image": "maven:3.9-eclipse-temurin-21",
    "setup": ["mvn", "-B", "-q", "dependency:resolve"],
    "checks": { "build": ["mvn", "-B", "-q", "-DskipTests", "package"], "test": ["mvn", "-B", "-q", "test"] },
    "protectedPaths": ["pom.xml", ".github"]
  }
}
```

- The clone includes the repository's git submodules at the commit's revisions.
- `setup` runs once after cloning, with network but never the GitHub token. Then each check runs once on the unmodified code, still with network, so whatever a tool only downloads when it really runs (test providers, plugins, modules) is there later. Those results are recorded as the baseline (`GRAPH_BASELINE_CHECKED`). Checks need no offline flags: later runs simply have no network.
- `checks` run with no network (only the repository's `services`, if any), after the agent finishes, and decide whether the change passes. `scripts` picks which ones run; a name with no check is reported as "not available", not as a failure.
- After that, the container is saved as a snapshot image (`docker commit`), and checks and the agent's sandbox run from it. Whatever setup installed outside the repository (`~/.m2`, `~/.cache/pip`, system packages) is kept without knowing any tool. The snapshot is deleted with the workspace.
- The snapshot is also kept as the repository's cache (`agent-cache-<repository>:<environment hash>`) for `EXECUTION_SNAPSHOT_MAX_AGE_HOURS` (default 24; `0` turns it off), as Codex caches its containers. Later runs start from it and run setup again with network, so changed dependencies are still installed but nothing already there is downloaded again. A changed environment uses a new cache; an expired one is rebuilt from the image. Caches are never shared between repositories.
- Files a check creates (`__pycache__`, `target/`, coverage) are never part of the change either.
- A check that already failed on the unmodified code (a test broken by the environment, or a flaky one) doesn't block the change if it fails again, as with Copilot's or Codex's agents: it still runs, the agent is told it was failing before, and the draft PR and the ticket comment say so. A check that passed before and fails after is run once more: failing again, it blocks; passing, it doesn't, and the draft PR and the ticket comment say it failed once, so the approver can check the change didn't make it intermittent. An already-failing check can't show new breakage inside it, so the reviewer and the approver decide.
- `services` are containers the checks need, such as a database or a cache: `"services": [{ "name": "db", "image": "postgres:16", "env": { "POSTGRES_PASSWORD": "test" }, "ready": ["pg_isready", "-U", "postgres"] }]` (up to 5). Each run starts its own on a private Docker network (`--internal`) shared only with its setup, checks and sandbox, which reach each one by `name` (here host `db`); nothing on that network reaches the internet. `ready` runs inside the service until it succeeds (within `readyTimeoutSeconds`, default 120) before anything uses it. They are removed, with their volumes, together with the workspace. Discovery is told about them but does not propose them; a person declares them.
- `testFilePatterns` (regular expressions) replace the default conventions (`tests/`, `*.test.*`, `*_test.*`, `test_*`, `*Test.*`, ...). Existing tests may not be edited; new ones may.
- `reports` names, per check, the repository paths its reports are written to, for example `{"test": ["target/surefire-reports"]}`. When that check fails verification, its whole output and those files are kept with the attempt as `LOG` artifacts (listed by `GET /api/executions/:id`, stored under `ARTIFACT_ROOT`), up to `executionPolicy.maxReportBytes` of report files (default 20 MB, 0 keeps none).
- `protectedPaths` default to CI and devcontainer files.
- `dependencyFiles` names the files that list the project's dependencies (manifests and lockfiles, for example `["pom.xml"]`). The agent may not change them, on top of `protectedPaths`. Discovery proposes them with the environment; for a repository set up before, add them yourself. While neither setting names them, the change's comment and pull request say that a changed dependency file is not stopped.
- Secrets the setup or the checks need (a private registry token, a test-mode API key) are `setupSecrets` and `testSecrets` on the repository, not part of the toolchain; see [Security model](SECURITY_MODEL.md).
- An image that is not on the server yet is downloaded first, with its own limit: `EXECUTION_IMAGE_PULL_TIMEOUT_SECONDS` (default 3600, 0 for none). The default image is about 4 GB, so the first run of a new repository can take a while; `docker pull` it beforehand to avoid the wait.
- While an image download, a devcontainer build, setup or a check runs, the execution records a `GRAPH_STEP_PROGRESS` event about once a minute (`EXECUTION_PROGRESS_INTERVAL_SECONDS`, default 60) with the step, its command, the elapsed time and the end of its output (secrets masked). A step with no new output for `EXECUTION_HUNG_AFTER_SECONDS` (default 600) is marked as possibly hung.
- On start and every hour, the app removes what ended runs left behind (snapshot, containers, network, clone), and environment caches and devcontainer builds older than `EXECUTION_SNAPSHOT_MAX_AGE_HOURS` for repositories with no run in progress. Only what its own database knows is touched. A run does not start with less than `EXECUTION_MIN_FREE_DISK_GB` (default 10) free after a sweep.
