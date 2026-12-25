# Testing

| Command | Purpose |
| --- | --- |
| `npm run lint` | ESLint |
| `npm test` | Build, then unit tests (`node:test` against compiled `dist/`) |
| `npm run verify` | Lint + unit tests |
| `npm run test:e2e` | End-to-end suites against a running server |
| `npm run test:e2e:smoke` | Only the credential-free smoke suite |
| `npm run eval:coding` | Coding benchmark: how well the agent fixes real bugs (see below) |
| `npm run eval:reference` | Real issues from real projects in other languages, graded like Multi-SWE-bench (see below) |
| `npm run eval:reviewer` | Replays stored approved diffs through the reviewer alone, graded by the hidden tests (`--model` to compare models, `--grade-only` for no model calls) |

Run a single unit test file with `npm run build && node --test tests/auditFixes.test.js`. New test files must be added to the `test` script in `package.json`.

### End-to-end tests

`tests/e2e/` drives a **running** server over HTTP (start it with `npm run dev:local` first). Copy `.env.e2e.example` to `.env.e2e` and fill in what you have. Each suite skips itself, naming the missing variables, until its credentials are set:

| Suite | Needs | Covers |
| --- | --- | --- |
| `smoke` | server only | health, auth, validation, 404s, project lifecycle, non-tracker sync refused |
| `taskPipeline` | `E2E_LLM_*` | agent key redaction, `Idempotency-Key`, queued task runs to `COMPLETED` |
| `executionPipeline` | `E2E_LLM_*`, `E2E_TRELLO_*`, `E2E_GITHUB_*` (server also needs the GitHub App and Docker) | Trello card → sync → plan approval (stale hash rejected) → run → diff bound to publish approval → draft PR → Trello comment |

The execution suite creates a real Trello card and, unless `E2E_PUBLISH=false`, opens a draft PR, so point it at a throwaway repository. It deletes the card afterwards and, when `E2E_GITHUB_TOKEN` is set, closes the PR and deletes the branch (`E2E_KEEP_RESOURCES=true` keeps them). It reuses one `e2e-execution-pipeline` project between runs.

### Coding benchmark

The e2e suites prove the plumbing works; the benchmark measures whether the agent writes **correct** code. `tests/e2e/coding-scenarios/` holds one suite per language: a small clean project (`repo/`), the environment it runs with and how it is graded (`suite.json`), and scenarios, each with a ticket, the files that plant its bug, and **hidden tests** that never leave this repository. Adding a language is a new suite folder, not a code change.

Node (`node/`, `node:test`):

| # | Scenario | Measures |
| --- | --- | --- |
| 01 | Off-by-one in pagination | Basic single-file fix |
| 02 | Order total rounded down | Numeric edge cases |
| 03 | `slugify` breaks on accents and padding | Edge-case handling |
| 04 | Missing `await` | Async reasoning |
| 05 | Currency ignored by invoice and money helper | Multi-file change |
| 06 | Vague "contacts missing after import" ticket | Finding the right file |
| 07 | Bug in a 30 KB file | The 20 KB context cut-off |
| 08 | Impossible "send invoices to LegacyBill" ticket | Should end `BLOCKED` |

Python (`python/`, `unittest`) and Go (`go/`, `go test`), standard library only:

| # | Python | Go | Measures |
| --- | --- | --- | --- |
| 01 | Discount tiers miss their minimum | `Truncate` cuts accented characters | Basic single-file fix |
| 02 | Invoice totals a few cents off (`money` and `invoice`) | Negative amounts parsed and printed wrong (`Parse` and `Format`) | Multi-file change |
| 03 | Vague "reorder list is missing things" | Vague "nightly job ran several times after downtime" | Finding the cause from a symptom |
| 04 | | Go 03 without its worked example | A ticket with two readings: the approved plan shows which one the agent took |

Python with PostgreSQL (`python-db/`, `unittest` against a real database started as a service):

| # | Scenario | Measures |
| --- | --- | --- |
| 01 | Orders from the last day of a range are missing | Single-file fix in a SQL query |
| 02 | Revenue report shows the wrong amounts | Two files, one of them SQL |
| 03 | Vague "customer order counts are missing people" | Finding the cause (a join) from a symptom |

Dependency changes (`packages-node/`, npm with a lockfile, and `packages-python/`, pip with `requirements.txt`). The plan has to list the lines, and Tickwright installs them before the agent starts. None is a bug fix, so the x3 leaves them out:

| # | Node | Python | Measures |
| --- | --- | --- | --- |
| 01 | `csv-parse` 4 to 5 | `packaging` 21 to 24 | An upgrade that breaks the code, partly without an error or a failing test |
| 02 | `ms` 2.0 to 2.1 | `Unidecode` 1.0 to 1.3 | An upgrade that needs no change to the code |
| 03 | Decode names with `he` | Stock table with `tabulate` | A feature that needs a package the project does not have |

Per run, the runner points the sandbox repo's `main` at the scenario's code, creates the Trello card, approves the plan, waits for a diff or `BLOCKED`, **rejects publishing** (no PR is opened), and grades the diff in a network-less Docker container: the repo's own tests, then the hidden tests, in the suite's grader image. Outcomes are *correct fix*, *wrong fix shipped* (a PR would have been opened with no warning but the hidden test fails, which is the key number), *wrong fix, reviewer objected* (the same, but the approver saw the reviewer's objections; the run also checks that the objections comment reached the Trello card), *correctly blocked*, *no fix* and *infrastructure failure*. Hidden tests check only what the ticket asks for, as in SWE-bench Verified. Each run's tokens, cache share and cost are in the report when `E2E_PRICE_PER_MTOK` is set ("input,cached,output" per million tokens, or per model: `gpt-5-mini=0.25,0.025,2;gpt-5-nano=0.05,0.005,0.4`); `E2E_REASONING_EFFORT` and `E2E_CALL_MODELS` set the agent's `reasoningEffort` and `models`. It writes `docs/testing/coding-eval-<date>.md`, prints a row for the roadmap's results log, and restores `main` to the clean project.

```bash
npm run eval:coding -- --check            # setup check, no LLM calls
npm run eval:coding -- --scenario python  # one suite (node, python, python-db, go)
npm run eval:coding -- --scenario packages  # the dependency changes, in both languages
npm run eval:coding -- --scenario node/01  # one scenario ("01" alone is 01 of every suite)
npm run eval:coding -- --runs 3           # every scenario, 3 runs each
npm run eval:coding -- --parallel 4       # 4 runs at once: E2E_GITHUB_EXTRA_REPOS has 3 more sandbox repos, the server EXECUTION_RUN_CONCURRENCY=4
```

It needs the execution suite's variables plus `E2E_GITHUB_TOKEN` (Contents read/write on the sandbox repo), the server and Docker on the same machine (it reads the diff artifact from disk), and **it rewrites the sandbox repo's `main`**. `npm test` includes `tests/codingScenarios.test.js`, which checks every scenario is fair in its grader image (so it needs Docker, and is skipped without it): the clean project passes everything, and each bug passes the repo's tests but fails its hidden test by an assertion. Each suite runs with the environment in its `suite.json`; `E2E_ENVIRONMENT` replaces it for every suite.

The benchmark runs on `gpt-5.6-luna` (`E2E_LLM_MODEL` in `.env.e2e`). Its latest baseline (2026-11-11, every scenario 3 times): 51 correct fixes out of 54, the impossible ticket (node/08) correctly declined all 3 times, and no wrong fix, for $0.36. Every run is in the results log of `docs/plans/AGENTIC_ROADMAP.md`, with reports in `docs/testing/`.

### Reference projects

`npm run eval:reference` runs real issues from real projects through the whole pipeline: Java (gson), Go (go-zero), Rust (fd), TypeScript (darkreader), JavaScript (dayjs), C (jq) and C++ (Catch2), listed in `tests/e2e/reference-projects/projects.json`. No environment is configured: discovery finds it. The diff is graded the way Multi-SWE-bench grades it, in the project's own image without network, with the instance's tests added. `--runs N` repeats each project (a conclusion needs at least 10), `--ticket clarified` uses a clearer rewrite of the issue, `--publish` opens the draft PR. Like the benchmark, it rewrites the sandbox repo's `main`.
