# API and configuration

## API reference

All routes are under `/api` and require the bearer token.

| Area | Endpoints |
| --- | --- |
| Projects | `POST/GET /projects`, `GET/PATCH/DELETE /projects/:id` |
| Agents | `POST/GET /agents`, `GET/PUT/DELETE /agents/:id` |
| Skills | `POST/GET /skills`, `GET/PUT/DELETE /skills/:id`, `POST /skills/assign` |
| Tasks | `POST /tasks` (202, `Idempotency-Key`), `GET /tasks`, `GET /tasks/:id` |
| LLM | `GET /llm/providers`, `POST /llm/discover`, `GET /llm/models` (`X-Provider-Api-Key`), `GET /llm/usage`, `GET /llm/usage/today` (tokens used today against `LLM_DAILY_TOKEN_LIMIT`) |
| Repositories | `POST/GET /repositories`, `PATCH /repositories/:id` (environment, policy and limits, `setupSecrets`, `testSecrets`, `environmentProposal: null` to discard a discovered environment), `POST /repositories/:id/environment/approve` (approve a discovered environment) |
| Integrations | `POST/GET /integrations`, `POST /integrations/:id/sync` |
| Work items | `GET /work-items`, `GET /work-items/:id` |
| Executions | `POST/GET /executions`, `GET /executions/:id`, `POST /executions/:id/plans`, `POST /executions/:id/approvals/plan\|publish` |

Behaviour worth knowing:
- Repository create and update requests accept `executionPolicy.maxRunTokens` from 200,000 through 50,000,000 (whole numbers). Omitting it uses `EXECUTION_MAX_TOKENS`; the selected value is fixed for each newly created execution, while the daily LLM allowance remains shared.
- `POST /api/setup/repositories/limits` sets only a repository's five run limits (`maxRunSeconds`, `maxAgentSteps`, `maxRunTokens`, `maxChangedFiles`, `maxInstructionChars`) and keeps the rest of its `executionPolicy`; one left out goes back to the default. `PATCH /api/repositories/:id` still replaces the whole `executionPolicy`.
- `POST /api/setup/project` (`projectId`, and `name`, `monthlyTokens` or both) renames a project or sets its monthly token allowance: 1,000,000 through 1,000,000,000, or `null` for none. With an allowance, new executions ignore `maxRunTokens`; once it is used up, new planning and coding wait until the month turns (UTC) or it is raised. `GET /api/setup/model` returns each project's use.
- `POST /api/setup/model` (`provider`, `model`, and optionally `projectId`, `steps`, `keys`) sets a project's main model. `steps` gives `plan`, `code` and `review` a model of their own (`{provider, model}`, or `null` for the main one; a step left out keeps what it has), and `keys` adds or replaces API keys by provider. They are stored in the agent's `config.models` and, encrypted, `config.keys`, which no response returns. `POST /api/setup/models` lists a provider's models and, in `costs`, about what each step of one of the project's runs would cost on them.
- `POST /api/executions/:id/approvals/plan` (with `approved: true` or `revise: true`) and `POST /api/executions/:id/retry` take an optional `models`: `plan`, `code` and `review`, each `{provider, model}` or `null` for the project's. A step left out keeps what the run has. They are stored in `Execution.models`, without keys, and kept by retries and follow-up rounds unless the repository has moved to another project since. `GET /api/executions/:id` returns `steps`: the model each step used or would use, its tokens and its cost.
- `POST /api/setup/project/add` (`name`) makes a project, and `POST /api/setup/project/remove` (`projectId`) deletes one that holds no repositories, integrations, tickets, runs or tasks, together with its model. `POST /api/setup/github/repository` takes an optional `projectId`; without it the repository joins the setup's own project.
- `POST /api/setup/repositories/move` (`repositoryId`, `projectId`) moves a repository with its ticket sources and code-host connection. It answers 409 while one of its executions has not ended, and 400 when it has an enabled ticket source and the new project has no model. Past executions keep their project; a retry, a follow-up round and an execution started through the API always run in the repository's current project.
- Task creation returns `202 Accepted`; execution is asynchronous. Send a stable `Idempotency-Key` so client retries don't duplicate work.
- `POST /llm/discover` takes temporary credentials in the body; `GET /llm/models` takes them in `X-Provider-Api-Key`, never the URL.
- `/llm/usage` returns `501` when the provider has no safe usage API. It never runs paid inference as a probe.
- Syncing an integration that is not an issue tracker (e.g. `GITHUB`) returns `400`.

## Configuration

`.env.example` is the template; `.env.local` (Docker) and `.env.cloud` (Prisma Accelerate) are loaded by the `dev:*` scripts.

| Group | Variables |
| --- | --- |
| Core | `NODE_ENV`, `PORT`, `DATABASE_URL`, `RABBITMQ_URL`, `ENCRYPTION_KEY` |
| API access | `API_AUTH_TOKEN`, `API_AUTH_ACTOR`, `AUTH_DISABLED`, `CORS_ORIGINS`, `API_RATE_LIMIT_PER_MINUTE` |
| LLM | `LLM_PROVIDERS` (and the key variables its entries name), `LLM_DEFAULT_PROVIDER`, `LLM_DEFAULT_MODEL`, `LLM_DAILY_TOKEN_LIMIT`, `LLM_REQUEST_TIMEOUT_MS`, `LLM_MAX_OUTPUT_TOKENS`, `LLM_RATE_LIMIT_RETRIES` |
| Task pipeline | `TASK_MAX_ATTEMPTS`, `TASK_RETRY_DELAY_MS`, `TASK_LEASE_MS`, `GENERATED_CODE_MAX_FILES`, `GENERATED_CODE_MAX_FILE_BYTES`, `STORE_RAW_LLM_OUTPUT` |
| Execution pipeline | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `INTEGRATION_POLL_INTERVAL_MS`, `EXECUTION_LEASE_MS`, `EXECUTION_RUN_CONCURRENCY`, `EXECUTION_PLAN_CONCURRENCY`, `PLAN_MAX_VERSIONS`, `EXECUTION_AGENT_MODE`, `AGENT_MAX_STEPS`, `EXECUTION_MAX_TOKENS`, `EXECUTION_MAX_DURATION_SECONDS`, `WORKSPACE_ROOT`, `KEEP_WORKSPACES`, `ARTIFACT_ROOT` |
| Repository environment | `EXECUTION_DEFAULT_IMAGE`, `EXECUTION_IMAGE_PULL_TIMEOUT_SECONDS`, `EXECUTION_DISCOVERY_MAX_ATTEMPTS`, `EXECUTION_SNAPSHOT_MAX_AGE_HOURS`, `EXECUTION_MIN_FREE_DISK_GB`, `EXECUTION_PROGRESS_INTERVAL_SECONDS`, `EXECUTION_HUNG_AFTER_SECONDS` |
| Messaging | `CONSUMER_MAX_ATTEMPTS`, `CONSUMER_RETRY_DELAY_MS` |
| HTTP connector | `MCP_HTTP_ALLOWED_HOSTS`, `MCP_HTTP_ALLOW_PRIVATE_IPS`, `MCP_HTTP_TIMEOUT_MS`, `MCP_HTTP_MAX_RESPONSE_BYTES` |

Defaults and comments are in `.env.example`; `src/config.ts` is the single place they are read.

### LLM providers

`LLM_PROVIDERS` is the one list of every provider agents can use, OpenAI, Gemini and Anthropic included. Unset, it is these three, each reading its key from `OPENAI_API_KEY`, `GEMINI_API_KEY` or `ANTHROPIC_API_KEY` when set. Set, it is the whole list: keep any of the three you still use. Any API that speaks OpenAI's `/models` and `/chat/completions` format (Groq, Mistral, DeepSeek, xAI, Together, Fireworks, OpenRouter, a LiteLLM proxy, or local Ollama / vLLM / LM Studio) is added with configuration only:

```bash
LLM_PROVIDERS='[
  {"key": "openai", "label": "OpenAI", "baseUrl": "https://api.openai.com/v1", "apiKeyEnv": "OPENAI_API_KEY", "supportsTools": true, "toolsApi": "responses"},
  {"key": "anthropic", "type": "anthropic", "apiKeyEnv": "ANTHROPIC_API_KEY"},
  {"key": "deepseek", "label": "DeepSeek", "baseUrl": "https://api.deepseek.com/v1", "apiKeyEnv": "DEEPSEEK_API_KEY", "supportsTools": true},
  {"key": "ollama", "baseUrl": "http://localhost:11434/v1"}
]'
```

Agents then use `"provider": "deepseek"` with a `model` the endpoint offers (`GET /api/llm/models?provider=deepseek`). `GET /api/llm/providers` lists every configured provider.

| Field | Meaning |
| --- | --- |
| `key` | Name agents use; lowercase letters, digits, dashes; unique in the list |
| `type` | `openai-compatible` (default), or `gemini` / `anthropic` for those vendors' own APIs. A native entry takes only `key`, `type`, `label`, `apiKeyEnv` and `prices` |
| `baseUrl` | API root, required for `openai-compatible`. `https` only; `http` is allowed for `localhost` outside production |
| `apiKeyEnv` | Environment variable holding the server's key. Omit for keyless local servers or when each agent sets `config.apiKey` |
| `supportsTools` | Whether the endpoint supports tool calling (default `false`) |
| `toolsApi` | `chat` (default) for Chat Completions, or `responses` for the OpenAI Responses API |
| `modelPrefixes` | Optional: list only models whose id starts with one of these |
| `label` | Optional display name used in errors and model lists |
| `prices` | Optional, by model id: `{"gpt-6.2-sol": {"inputPer1M": 2, "cachedPer1M": 0.5, "outputPer1M": 8}}`, dollars per million tokens. `cachedPer1M` is optional; without it cached input is billed as input, so the cost is an upper bound. `GET /api/llm/usage/summary` shows a cost only for a model with a price, and nothing is guessed for the rest |

**Prices in the database.** A price set in `prices` applies to every past call of that model. To keep a run at the price that applied when it ran, store prices instead: `POST /api/llm/prices` with `{"provider": "openai", "model": "gpt-5.6-luna", "inputPer1M": 0.2, "cachedPer1M": 0.02, "outputPer1M": 1.2, "validFrom": "2026-12-11", "source": "OpenAI pricing page, read 2026-12-11"}` (`cachedPer1M`, `validFrom`, which is now when left out, and `source` are optional). A call is priced with the newest stored price that started on or before it; a model with no stored price (or only one that starts later) falls back to `prices` above. A price is never edited: a new price with a later `validFrom` replaces it from then on, and `DELETE /api/llm/prices/:id` removes one entered by mistake. `GET /api/llm/prices` lists them. These endpoints need the API token and are not passed on by the web page, which cannot change them.

The server refuses to start if a profile is invalid (bad URL, duplicate key, `apiKeyEnv` not set). Base URLs come only from this configuration: an agent chooses a provider key, never a host, so it cannot make the server send a key elsewhere.

An agent without a `provider` uses `LLM_DEFAULT_PROVIDER` and `LLM_DEFAULT_MODEL` (default `gemini` / `gemini-flash-latest`); an agent with a provider but no model fails with a clear error. APIs with their own format (e.g. AWS Bedrock, Vertex AI) still need a native provider class in `src/services/llm/providers/`.

The default OpenAI entry makes tool calls through the Responses API (`"toolsApi": "responses"`). It keeps the model's reasoning from one step to the next, sent back encrypted with `store: false`, so nothing is kept at OpenAI; newer models such as `gpt-5.6-luna` refuse tools with reasoning on Chat Completions. A listed OpenAI entry needs `"toolsApi": "responses"` too; without it, it uses Chat Completions.
