# How it works

## Architecture

One Node process serves the HTTP API and runs the background workers. Work is handed between them through RabbitMQ, and every state change is stored in PostgreSQL first.

Each box links to its source file. (Diagram drafted with [GitDiagram](https://gitdiagram.com/zack10/tickwright).)

```mermaid
flowchart TD

subgraph group_api["API and Projects"]
  node_api["HTTP API<br/>security headers → CORS → auth → rate limit<br/>[index.ts]"]
  node_execution_routes["Execution routes<br/>[executionRoutes.ts]"]
  node_execution_controller["Execution controller"]
  node_project_controller["Project management"]
end

subgraph group_execution["Ticket Execution"]
  node_poller["Integration poller<br/>every 30 s"]
  node_ingestion["Ticket ingestion"]
  node_tracker["Tracker adapters<br/>[trackerRegistry.ts]"]
  node_execution_service["Execution state"]
  node_worker["Execution workers<br/>plan · run · publish<br/>[executionWorker.ts]"]
  node_workspace["Docker workspace<br/>repository image"]
  node_ticket_conversation["Ticket approvals"]
end

subgraph group_llm["LLM and Agents"]
  node_planning["Plan generation<br/>[planning.ts]"]
  node_run_graph["Execution run graph<br/>[executionGraph.ts]"]
  node_sandbox["Agent tools<br/>[tools.ts]"]
  node_llm_service["LLM service<br/>[LLMService.ts]"]
  node_provider_registry["Provider registry<br/>[registry.ts]"]
  node_agent_runner["Task agent<br/>[agentRunner.ts]"]
end

subgraph group_messaging["Queues and State"]
  node_database[("PostgreSQL<br/>[db.ts]")]
  node_outbox["Outbox flusher<br/>every 2 s<br/>[outboxService.ts]"]
  node_task_queue["Task queue"]
end

node_client(("API client / UI"))
node_trello["Trello tracker"]
node_rabbit["RabbitMQ<br/>agent_exchange"]
node_providers["LLM providers<br/>Gemini · Anthropic · OpenAI-compatible"]
node_github["GitHub"]

node_client -->|"HTTPS + Bearer token"| node_api
node_api -->|"routes requests"| node_execution_routes
node_execution_routes -->|"dispatches"| node_execution_controller
node_execution_controller -->|"creates and approves"| node_execution_service
node_execution_controller -->|"syncs tracker"| node_ingestion
node_project_controller -->|"reads and writes"| node_database
node_poller -->|"syncs trackers"| node_ingestion
node_ingestion -->|"selects adapter"| node_tracker
node_tracker -->|"fetches tickets"| node_trello
node_ingestion -->|"upserts work items"| node_database
node_ingestion -->|"creates executions"| node_execution_service
node_execution_service -->|"stores state"| node_database
node_execution_service -->|"records events"| node_outbox
node_outbox -->|"publishes with confirms"| node_rabbit
node_rabbit -->|"dispatches jobs"| node_worker
node_worker -->|"runs planning"| node_planning
node_worker -->|"runs execution"| node_run_graph
node_run_graph -->|"clones and verifies"| node_workspace
node_run_graph -->|"uses tools"| node_sandbox
node_run_graph -.->|"requests model calls"| node_llm_service
node_llm_service -->|"selects provider"| node_provider_registry
node_provider_registry -->|"routes calls"| node_providers
node_worker -->|"handles replies"| node_ticket_conversation
node_ticket_conversation -->|"reads and comments"| node_trello
node_worker -->|"opens draft PR"| node_github
node_worker -->|"stores execution data"| node_database
node_api -->|"queues tasks"| node_task_queue
node_task_queue -->|"runs task agent"| node_agent_runner
node_agent_runner -.->|"requests completions"| node_llm_service
node_task_queue -->|"publishes task"| node_rabbit

click node_api "https://github.com/zack10/tickwright/blob/main/src/index.ts"
click node_execution_routes "https://github.com/zack10/tickwright/blob/main/src/routes/executionRoutes.ts"
click node_execution_controller "https://github.com/zack10/tickwright/blob/main/src/controllers/executionController.ts"
click node_project_controller "https://github.com/zack10/tickwright/blob/main/src/controllers/projectController.ts"
click node_database "https://github.com/zack10/tickwright/blob/main/src/db.ts"
click node_poller "https://github.com/zack10/tickwright/blob/main/src/services/integrationPollingService.ts"
click node_ingestion "https://github.com/zack10/tickwright/blob/main/src/services/ingestionService.ts"
click node_tracker "https://github.com/zack10/tickwright/blob/main/src/integrations/trackerRegistry.ts"
click node_execution_service "https://github.com/zack10/tickwright/blob/main/src/services/executionService.ts"
click node_outbox "https://github.com/zack10/tickwright/blob/main/src/services/outboxService.ts"
click node_worker "https://github.com/zack10/tickwright/blob/main/src/services/executionWorker.ts"
click node_planning "https://github.com/zack10/tickwright/blob/main/src/services/agentGraph/planning.ts"
click node_run_graph "https://github.com/zack10/tickwright/blob/main/src/services/agentGraph/executionGraph.ts"
click node_workspace "https://github.com/zack10/tickwright/blob/main/src/services/workspaceService.ts"
click node_sandbox "https://github.com/zack10/tickwright/blob/main/src/services/sandbox/tools.ts"
click node_llm_service "https://github.com/zack10/tickwright/blob/main/src/services/llm/LLMService.ts"
click node_provider_registry "https://github.com/zack10/tickwright/blob/main/src/services/llm/registry.ts"
click node_ticket_conversation "https://github.com/zack10/tickwright/blob/main/src/services/ticketConversation.ts"
click node_task_queue "https://github.com/zack10/tickwright/blob/main/src/services/taskQueueService.ts"
click node_agent_runner "https://github.com/zack10/tickwright/blob/main/src/services/agentRunner.ts"

classDef toneBlue fill:#dbeafe,stroke:#2563eb,stroke-width:1.5px,color:#172554
classDef toneAmber fill:#fef3c7,stroke:#d97706,stroke-width:1.5px,color:#78350f
classDef toneMint fill:#dcfce7,stroke:#16a34a,stroke-width:1.5px,color:#14532d
classDef toneRose fill:#ffe4e6,stroke:#e11d48,stroke-width:1.5px,color:#881337
classDef toneIndigo fill:#e0e7ff,stroke:#4f46e5,stroke-width:1.5px,color:#312e81
class node_api,node_execution_routes,node_execution_controller,node_project_controller,node_client toneBlue
class node_poller,node_ingestion,node_tracker,node_execution_service,node_worker,node_workspace,node_ticket_conversation toneAmber
class node_planning,node_run_graph,node_sandbox,node_llm_service,node_provider_registry,node_agent_runner toneMint
class node_database,node_outbox,node_task_queue toneRose
class node_trello,node_rabbit,node_providers,node_github toneIndigo
```

| Component | Where | Role |
| --- | --- | --- |
| HTTP API | `src/routes`, `src/controllers`, `src/middleware` | Validates requests with Zod, delegates to services, formats errors via `AppError` |
| Execution state machine | `src/services/executionService.ts` | Creates executions, submits plans, decides approvals; writes outbox events in the same transaction |
| Outbox flusher | `src/services/outboxService.ts` | Publishes pending `OutboxEvent` rows to RabbitMQ |
| Execution workers | `src/services/executionWorker.ts` | Consume `execution.plan`, `execution.run`, `execution.publish`; deduplicate with `InboxReceipt`; hold run leases |
| Run graph | `src/services/agentGraph/` | LangGraph state machine that plans, edits, verifies and reviews a change |
| Workspace | `src/services/workspaceService.ts` | Docker clone, verification, diff, and publish-from-fresh-clone |
| Issue trackers | `src/integrations/trackerRegistry.ts` | Pluggable `IssueTrackerAdapter`s: Trello and GitHub Issues |
| Source control | `src/integrations/githubApp.ts` | GitHub App auth, base SHA, draft pull requests |
| LLM layer | `src/services/llm/` | Provider routing, output checks, rate-limit retries |
| Task pipeline | `src/services/taskQueueService.ts`, `agentRunner.ts` | General LLM tasks with retries and leases |

If RabbitMQ is unavailable at startup in non-production, the API still starts in degraded mode (`/health` reports it).

### Where output is written on disk

The two pipelines write to different folders. All three are gitignored.

| Folder | Pipeline | What's in it |
| --- | --- | --- |
| `generated-code/<project>/` | Task pipeline | Files from an agent's `FILE` blocks in a task reply. This is the task's final output. |
| `workspaces/<executionId>/` (`WORKSPACE_ROOT`) | Execution pipeline | A full clone of the target repo where the agent edits files and verification runs. It's a scratch copy, not the output, and is deleted when the run step ends (set `KEEP_WORKSPACES=true` to keep it for debugging). |
| `artifacts/<executionId>.diff` (`ARTIFACT_ROOT`) | Execution pipeline | The exact diff that was verified, reviewed and approved. This is what gets published. |

Publishing never reads `workspaces/`. It clones the repository fresh, applies the `.diff` from `artifacts/`, and pushes, so the PR always contains exactly the approved bytes.

## How the Trello → pull request workflow runs

### End to end

```mermaid
sequenceDiagram
    autonumber
    actor Human as Reviewer
    participant T as Trello
    participant API as API + workers
    participant G as Run graph
    participant D as Docker workspace
    participant L as LLM
    participant GH as GitHub

    API->>T: poll board (or POST /integrations/:id/sync)
    T-->>API: cards with the eligible label
    API->>API: upsert WorkItem, create Execution (idempotent per card revision)
    API->>GH: pin base SHA, clone it
    API->>L: triage (may decline), then the plan with its examples and questions
    API->>API: submit the agent's plan → AWAITING_PLAN_APPROVAL
    API->>T: comment with the plan and how to answer
    loop until approved, rejected or PLAN_MAX_VERSIONS
        Human->>T: reply /approve, /reject <reason>, or feedback
        API->>T: read replies when polling (the API takes the same decisions)
        API->>L: on feedback, a revised plan, commented again
    end
    API->>G: run worker claims execution (lease)
    G->>D: clone the pinned SHA, resolve environment, setup (no token)
    G->>L: file edits following the approved plan
    G->>D: write files, run the repository's checks (network off)
    G->>L: review the diff
    G->>API: store DIFF artifact → AWAITING_PUBLISH_APPROVAL
    API->>T: comment with the changed files, checks and any reviewer objections
    Human->>T: reply /approve, /reject <what should change> (back to planning), or /reject (or POST /approvals/publish {snapshotHash = diff hash})
    API->>D: fresh clone, git apply approved diff, push branch
    API->>GH: open draft pull request
    API->>T: comment with PR link
```

Both approvals must quote the `snapshotHash` of the pending approval, so a reviewer can only approve exactly what they saw. The publish step re-checks that hash against the stored diff. The pull request is opened from the commit the change was verified on, even if the target branch has moved since.

### Deciding on the ticket

The plan step reads the ticket and the repository at a pinned commit and posts the agent's plan on the ticket: what it understood as concrete examples, the readings it is unsure between, the files it expects to change and how it will check them. In `tool_loop` mode it reads the code itself with the read-only tools (`list_files`, `read_file`, `search_code`, each step a `PLAN_STEP` event), and each example says what the code gives today and what it should give after the change ("now 1400; after the change 700"), so a ticket sentence describing the bug is not planned as the goal. In `single_shot` mode it gets a sample of the relevant files instead. The run later clones the same commit and follows the approved plan.

When nothing will test the change (the repository has no checks), or the checks will only be proposed during the run, the plan comment says so before anyone approves. When the checks exist but may not exercise the change, the plan comment, the change comment and the draft PR say so too: the repository has no test files, or no test names a file to change (or changed) by its path or contents. That is a name match, not real coverage, but it tells the approver when a passing check means little.

People decide by replying on the ticket, or through the API (a frontend is just another client of it):

| Reply on the ticket | API | Effect |
| --- | --- | --- |
| `/approve [note]` | `POST /executions/:id/approvals/plan` `{ approved: true, snapshotHash }` | Plan approved; the note reaches the agent with the plan |
| any other text, or `/reject <what should change>` | `{ approved: false, revise: true, comment, snapshotHash }` | The agent revises the plan with that feedback and posts the next version (at most `PLAN_MAX_VERSIONS`, default 5, then BLOCKED) |
| `/reject` alone | `{ approved: false, comment, snapshotHash }` | Execution canceled |

A reply that looks like an unknown command (`/aprove`) gets a hint instead of a revision. On a change waiting to be published, `/approve` opens the draft PR, `/reject <what should change>` goes back to planning with that feedback, and `/reject` alone cancels; other text gets a hint. Only approvers decide: the tracker connection's config lists them (`"approvers": ["trello-username-or-member-id"]`). Without that list, replies are not read at all and only the API decides. Only `/approve` approves, so free text can at worst cost a revised plan. A reply counts once, and only when it was written after the pending approval was requested (replies written while the agent is revising are not read). The agent signs its own comments ("— Agent Orchestrator") and never reads a signed comment as a reply, since locally it posts with the person's Trello token. Replies are read when the tracker is polled (`INTEGRATION_POLL_INTERVAL_MS`).

### Execution states

```mermaid
stateDiagram-v2
    [*] --> INGESTED: card synced
    INGESTED --> PLANNING: plan worker
    PLANNING --> AWAITING_PLAN_APPROVAL: plan submitted
    PLANNING --> BLOCKED: ticket declined
    AWAITING_PLAN_APPROVAL --> PLANNING: feedback (revise)
    AWAITING_PLAN_APPROVAL --> BLOCKED: PLAN_MAX_VERSIONS plans
    AWAITING_PLAN_APPROVAL --> QUEUED: plan approved
    AWAITING_PLAN_APPROVAL --> CANCELED: plan rejected
    QUEUED --> RUNNING: run worker claims lease
    RUNNING --> VERIFYING: edits written
    RUNNING --> QUEUED: transient error / lease expired
    VERIFYING --> QUEUED: transient error / lease expired
    VERIFYING --> AWAITING_PUBLISH_APPROVAL: verified diff (reviewed, or with the reviewer's objections)
    RUNNING --> BLOCKED: 3 failed attempts
    VERIFYING --> BLOCKED: 3 failed attempts
    AWAITING_PUBLISH_APPROVAL --> PUBLISHING: diff approved
    AWAITING_PUBLISH_APPROVAL --> PLANNING: rejected with feedback
    AWAITING_PUBLISH_APPROVAL --> CANCELED: diff rejected
    PUBLISHING --> COMPLETED: draft PR opened
    COMPLETED --> [*]
    BLOCKED --> [*]
    CANCELED --> [*]
    FAILED --> [*]
    note right of FAILED
        Any non-final state moves to FAILED
        when retries are exhausted or the
        error is non-retryable (lastError is set).
    end note
```

- A server works on `EXECUTION_RUN_CONCURRENCY` runs and `EXECUTION_PLAN_CONCURRENCY` plan steps at once (default 1 each). Runs hold a lease (`EXECUTION_LEASE_MS`) renewed by a heartbeat. If a worker dies, a sweep requeues the run once the lease expires.
- A requeued run resumes from its last completed graph step (`GraphCheckpoint`), not from the clone. A failed model call is retried with backoff before it fails the step.
- Transient failures are retried; a changed diff, exhausted LLM credits or a long quota wait fail immediately.
- Trello gets a comment on plan, block, failure and PR creation, and when a change reaches publish approval with the reviewer's objections.

### Inside a run

The run step is a LangGraph state graph (`src/services/agentGraph/executionGraph.ts`). Each change gets up to 3 attempts; feedback from a failed attempt is fed into the next one. A retry normally starts from a clean checkout of the base commit, so it never builds on a failed attempt's edits. The exception is a `tool_loop` attempt that ran out of its share of tokens or time part-way: the next attempt continues from its changes.

```mermaid
flowchart TD
    start([start]) --> load["load_context<br/>agent, plan task, base SHA, clone workspace,<br/>environment (configured, devcontainer or discovered),<br/>setup + baseline checks"]
    load --> inspect["inspect_repo<br/>file tree, relevant files"]
    inspect --> triage["triage_ticket<br/>LLM: can this ticket be done here?"]
    triage -->|declined| blocked
    triage -->|proceed| plan["plan_change<br/>LLM: internal plan"]
    plan -->|single_shot| impl["implement_change<br/>LLM: FILE blocks"]
    plan -->|tool_loop| loop["agent_loop<br/>LLM + sandbox tools until finish"]
    impl -->|output parsed| policy["enforce_policy<br/>file count, protected paths"]
    impl -->|malformed output| impl
    impl -->|3rd malformed output| blocked
    loop -->|finished with changes| policy
    loop -->|no changes, out of steps or budget share| analyze
    loop -->|declined, execution budget spent, 3rd failure| blocked
    policy -->|violation| analyze
    policy -->|allowed| verify["verify_change<br/>repository's checks in Docker, network off"]
    verify -->|pass| review["review_diff<br/>secret patterns, then LLM review<br/>(tool_loop: code-reading reviewer)"]
    verify -->|fail| analyze["analyze_failure<br/>LLM: guidance for next attempt"]
    review -->|objections or secret found, attempts left| analyze
    review -->|approved| artifact["create_diff_artifact<br/>DIFF + PUBLISH approval"]
    review -->|objections, last attempt| artifact
    analyze -->|attempts left| impl
    analyze -->|attempts left, tool_loop| loop
    analyze -->|none left| blocked(["block_execution<br/>BLOCKED"])
    verify -->|3rd failure| blocked
    review -->|secret found, 3rd attempt| blocked
    policy -->|3rd violation| blocked
    artifact --> done(["AWAITING_PUBLISH_APPROVAL"])
```

`EXECUTION_AGENT_MODE` picks how the change is made:

- `single_shot`: `implement_change` asks the model once per attempt for whole files. Use it for a provider without tool calling (an `LLM_PROVIDERS` profile without `"supportsTools": true`); in `tool_loop` mode such a provider fails the run with an error saying so.
- `tool_loop` (default; it measured better than `single_shot` on the Node benchmark, and every suite's baseline runs on it): `agent_loop` gives the model the sandbox tools (`src/services/sandbox/tools.ts`): `list_files`, `read_file`, `search_code`, `edit_file`, `run_check`, `run_command`, `skip_reproduction` and `finish`. It works step by step against a long-lived container with no network, until it calls `finish` or a budget runs out: `AGENT_MAX_STEPS` model calls per attempt (or the execution's `budget.maxSteps`), the execution's `budget.maxTokens` across all attempts, and its `budget.maxDurationSeconds`. The agent can also decline the ticket (`finish` with status `blocked`), which blocks the execution without retrying. Each model call is a `GRAPH_AGENT_STEP` event and each tool call a `ToolCall` row, so a run can be replayed.
  - The tools enforce the rules, not only the prompt: protected paths can't be edited, existing test files can't be changed (new ones can), and code can change only after a new test has failed or the agent has said with `skip_reproduction` why no test can show the change.
  - Old tool results are shortened in batches, so the start of the conversation stays the same and the provider's prompt cache keeps working.
  - Check and command output is capped at 10,000 characters with the start and the end kept, and `read_file` returns up to 400 lines per call. A repository can set `executionPolicy.maxToolOutputChars` (1,000-20,000) and `executionPolicy.maxReadLines` (50-400).
  - Setup may run for 15 minutes; a repository can set `executionPolicy.setupTimeoutSeconds` (60-7,200).
  - Each container of a run gets 2 CPUs, 2 GB of memory and 256 processes, a check or agent command may run for 5 minutes, and the agent may write files up to 500 KB; a repository can set `executionPolicy.sandboxCpus` (0.5-64), `sandboxMemoryMb` (512-262,144), `sandboxMaxProcesses` (64-32,768), `checkTimeoutSeconds` (30-7,200) and `maxFileBytes` (1,000-50,000,000).
  - A run is limited by its token budget (`EXECUTION_MAX_TOKENS`) and by time, 30 minutes; the 150 model calls per attempt are only a safety net; a repository can set `executionPolicy.maxAgentSteps` (5-200), `executionPolicy.maxRunSeconds` (300-14,400), and `executionPolicy.maxRunTokens` (200,000-50,000,000); omitting the token setting uses the server limit. The selected token limit is snapshotted when each execution is created, so policy changes do not alter existing runs.

In both modes, policy, verification and review run afterwards, independently of what the agent reports.

#### The reviewer advises, a person decides

In `tool_loop` mode the reviewer reads the code with read-only tools (`list_files`, `read_file`, `search_code`) and answers a fixed checklist: does the diff change the code that produces the wrong behaviour, is every name it adds used by the existing code, do the new tests call the existing code, does the ticket's example work. Our code makes the decision from the answers, so a reviewer that finds a problem can't still approve.

A test counts as evidence only if verification ran it. The command whose failure showed the problem (the agent's own new test) becomes a check that verification runs again on the finished change, and the reviewer gets the list of what verification ran: a new test file that no check runs proves nothing, however well it is written.

An objection goes back to the next attempt as feedback. Missing tests alone send a change back once per run. If the reviewer still objects after the last attempt, or a second time only over tests, the verified change is not thrown away. It goes to publish approval with the objections attached, and they appear at the top of the Trello comment and the draft PR description. Only the automatic secret check blocks a change outright. Suggestions that don't reject the change are shown with it.

#### Choosing models and reasoning per call

An agent can set a model and a reasoning effort for each kind of call, keyed by prompt name (`triage`, `plan`, `agent`, `analyze`, `review`, `reviewer`, `discover`, `implement`). Anything unset uses the agent's own model and the model's default effort.

```json
{
  "config": {
    "models": { "triage": { "provider": "openai", "model": "gpt-5-nano" } },
    "reasoningEffort": { "triage": "low", "plan": "low", "analyze": "low" }
  }
}
```

- `models` generalises the older `config.reviewer`, which still works as `models.review` and `models.reviewer`. A model of the agent's provider without its own `apiKey` uses the agent's key. Keys are encrypted and redacted like the agent's.
- `reasoningEffort` (`low`, `medium` or `high`) is sent to OpenAI-compatible APIs as `reasoning_effort`, and only when set, because models without reasoning reject it. Gemini ignores it for now; Anthropic's extended thinking is off already.
- A misspelt call kind or an unknown level is refused when the agent is saved.

#### Token limits

Every model call, from either pipeline, is recorded in the `LlmUsage` table with its tokens (input, of which read from the provider's cache, and output, of which reasoning) and what it was for (`plan.v3`, `agent.v6`, `task`, ...). `GET /api/executions/:id` returns them per model as `usage`. The first and last of these limits are checked before each call:

- **Per execution:** `budget.maxTokens` on the execution (set from the repository's `executionPolicy.maxRunTokens`, or `EXECUTION_MAX_TOKENS` when it is omitted, default 200,000) covers all of its calls: plan, loop, review and failure analysis. The value is snapshotted at creation; retries and follow-up executions take the repository's current setting when they are created. A plan and a review each end after at most 15 model calls and may use up to half of the tokens the run has left, so long project instructions do not cut their reading short.
- **Per project and month, when set:** `Project.monthlyTokens` (the Projects page) takes the place of the per-execution limit for new executions. It is checked before planning or coding starts, not before each call: work already going finishes, and new work waits in the outbox until the month turns (UTC) or the allowance is raised.
- **Per day, across everything:** `LLM_DAILY_TOKEN_LIMIT` (default 2,000,000 per UTC day, `0` to switch off). Once reached, new calls fail with a `TokenLimitError` that is not retried, and the execution fails with the reason. `GET /api/llm/usage/today` returns `{ used, limit, resetsAt }`.

A call that has started always finishes, so a limit can be passed by one call.

The LLM steps' prompts are versioned files in `src/prompts/execution/` (e.g. `implement.v1.md`). Each has a system part (fixed instructions) and a user part (ticket details). The active versions are listed in `src/prompts/index.ts`, and each run records them in its execution events (`promptVersions`, `promptVersion`). To change wording, add a new version instead of editing a released one.

The agent returns whole files in this format inside a JSON `actions` string; anything else is rejected and retried:

````text
FILE: src/pricing.js
```js
...complete new file content...
```
````

## Task pipeline

The original, general-purpose pipeline: run one LLM agent on a payload and store its structured result.

```mermaid
sequenceDiagram
    participant C as Client
    participant API
    participant DB as PostgreSQL
    participant MQ as RabbitMQ
    participant W as Task worker
    participant L as LLM

    C->>API: POST /api/tasks (Idempotency-Key)
    API->>DB: insert Task (PENDING), or return existing for the same key
    API->>MQ: publish task id (publisher confirms)
    API-->>C: 202 Accepted
    MQ->>W: deliver task id
    W->>DB: claim (PENDING → IN_PROGRESS, lease)
    W->>L: prompt built from agent, project and payload
    L-->>W: structured JSON output
    W->>DB: COMPLETED / FAILED, result, project context updates
    Note over W,MQ: failures wait in a delayed retry queue, up to TASK_MAX_ATTEMPTS
    C->>API: GET /api/tasks/:id
```

Generated files are written only under `generated-code/<project>/`, with file-count and size limits. A periodic sweep re-queues pending tasks and expired leases.

## Reliable messaging

Execution state changes are never published straight to RabbitMQ. They are written as `OutboxEvent` rows in the same database transaction, then flushed. Consumers record an `InboxReceipt` per message, so a redelivered message is processed once.

```mermaid
flowchart LR
    tx["Service transaction<br/>state change + OutboxEvent"] --> db[(PostgreSQL)]
    db --> flusher["Outbox flusher"]
    flusher -->|publisher confirms| ex[["agent_exchange"]]
    ex --> q["execution_run"]
    q --> consumer["Consumer<br/>skip if InboxReceipt exists"]
    consumer -->|success| receipt["write InboxReceipt, ack"]
    consumer -->|retryable error| retry["execution_run.retry<br/>waits CONSUMER_RETRY_DELAY_MS"]
    retry -->|TTL expires| q
    consumer -->|NonRetryableError or<br/>CONSUMER_MAX_ATTEMPTS reached| dead["execution_run.dead"]
    dead --> fail["Execution → FAILED<br/>with lastError"]
```

The same pattern applies to `execution_plan` and `execution_publish`. Inspect the `*.dead` queues in the RabbitMQ management UI (`http://localhost:25672`). In code, throw `NonRetryableError` (`src/utils/safeError.ts`) for failures that will not succeed on retry.

## Data model

Core entities (see `prisma/schema.prisma` for every field):

```mermaid
erDiagram
    Project ||--o{ Agent : has
    Project ||--o{ Repository : has
    Project ||--o{ IntegrationConnection : has
    Project ||--o{ WorkItem : has
    Project ||--o{ Execution : has
    Project ||--o{ Task : has
    Agent ||--o{ Task : runs
    Agent }o--o{ Skill : assigned
    WorkItem ||--o{ Execution : "one per revision"
    Repository ||--o{ Execution : targets
    Execution ||--o{ Plan : versions
    Plan ||--o{ PlanTask : contains
    PlanTask ||--o{ TaskAttempt : tries
    TaskAttempt ||--o{ ToolCall : "agent and reviewer tool calls"
    Execution ||--o{ Approval : gates
    Execution ||--o{ Artifact : produces
    Execution ||--o{ ExecutionEvent : "audit log"
    Execution ||--o{ LlmUsage : "tokens per model call"
```

`OutboxEvent` and `InboxReceipt` stand alone and back the messaging guarantees above. `GraphCheckpoint` stores the run graph's state after each step, so a requeued run resumes where it stopped. `LlmUsage` rows from the task pipeline carry a task id instead of an execution id. An execution's idempotency key is `workItemId:revisionHash`, so re-syncing an unchanged card never creates a second execution.

## Project structure

```text
src/
  index.ts              app wiring, background loops, graceful shutdown
  config.ts             all env-derived settings
  db.ts                 Prisma client (driver adapter or Accelerate)
  routes/ controllers/  HTTP layer
  middleware/           auth, CORS errors, rate limit, validation, error handler
  schemas/              Zod request schemas
  prompts/              versioned run-graph prompts (execution/*.vN.md) + loader
  services/
    executionService.ts     execution state machine + approvals
    executionWorker.ts      plan/run/publish consumers, leases, recovery
    outboxService.ts        transactional outbox flusher
    ingestionService.ts     tracker-neutral ticket ingestion
    integrationPollingService.ts
    workspaceService.ts     Docker clone/verify/diff/publish, long-lived run sandbox
    agentGraph/             LangGraph run graph, agent loop, repo context, repo policy, diff review
    llm/                    provider registry, providers, tool calling, retries, output errors
    sandbox/                agent and reviewer tools (list/read/search/edit/run_check/run_command/skip_reproduction/finish/verdict) with policy + ToolCall recording
    toolchain/              repository environments: configuration, devcontainer, discovery, checks
    taskQueueService.ts, agentRunner.ts, promptBuilder.ts   task pipeline
    rabbitMQService.ts      connection, subscribe with retry/dead-letter
  integrations/         tracker adapters + registry, GitHub App
  utils/                code writer, safe paths, crypto, safe errors, LLM output parsing
prisma/                 schema and committed migrations
tests/                  unit tests (against dist/) and tests/e2e/
docs/                   plans, specs, testing, guides, history

# created at runtime (gitignored)
generated-code/         task pipeline output
workspaces/             execution scratch clones, deleted after each run step
artifacts/              approved diffs, one per execution
```

## Known limits

- **Two trackers, one source host.** Trello and GitHub Issues are the issue trackers, and GitHub the only code host. Both are behind adapters (`IssueTrackerAdapter`, `SourceControlAdapter`).
- **Any language, still being proven.** The benchmark covers Node, Python (with and without PostgreSQL) and Go. The reference projects in other stacks have been run once each on an older model (`gpt-5-mini`), except the current Catch2 issue, which hasn't been run yet; on `gpt-5.6-luna`, only jq (C) has been measured so far, fixed 9 times in 10. Phase 4 of `docs/plans/AGENTIC_ROADMAP.md` is still in progress. The roadmap's "Known limitations" table lists every way the agent is still tied to one language, platform, service or kind of task, and the phase that removes each.
- **`single_shot` mode selects context by file name.** If you switch to it, the agent sees up to 12 files whose paths match ticket words, each cut at 20 KB, and returns whole files, so vague tickets and very large files are weak spots. The default `tool_loop` mode reads and searches the repository itself.
- **Vague tickets can still get a wrong fix.** The agent sometimes adds new code beside the faulty function instead of fixing it. The reviewer catches this and the approver sees its objections, but the change still reaches approval.
- **One HTTP connector**, not a full Model Context Protocol transport. Skills and MCP resources are stored and assignable but not yet included in prompts.
- **Process-local** rate limiting and logs. Multi-instance deployments need a shared limiter (e.g. Redis), centralized logs, metrics and tracing.
