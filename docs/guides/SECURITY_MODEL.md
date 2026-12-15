# Security model

**API access**
- All `/api/*` routes require `Authorization: Bearer <API_AUTH_TOKEN>`. Auth is skipped only when `AUTH_DISABLED=true` is set explicitly (refused in production); otherwise missing tokens get `401`.
- `GET /health` is intentionally unauthenticated for platform probes.
- Browsers are allowed only from origins in `CORS_ORIGINS`; an empty list blocks all browser origins.
- Production refuses to start without `API_AUTH_TOKEN`, `CORS_ORIGINS`, `DATABASE_URL` and `ENCRYPTION_KEY`.

**Secrets**
- A GitHub App stored by the setup page (ID and private key) is encrypted at rest and never returned.
- Tracker keys entered on the setup page are stored as any integration credential: encrypted, never returned.
- Agent API keys (`config.apiKey`, and those in `config.reviewer` and `config.models`) and integration credentials are encrypted at rest (`ENCRYPTION_KEY`) and redacted from API responses. An agent update (`PUT /api/agents/:id`) keeps every stored key it does not mention; `"apiKey": null` removes one.
- Logged errors omit query strings and headers (`describeError()`), so provider keys and tokens are not written to logs.
- Raw LLM output is not stored unless `STORE_RAW_LLM_OUTPUT=true`.
- A repository's secrets are set with `PATCH /api/repositories/:id` as `{ NAME: value }` (up to 20; `null` removes them), stored encrypted, and never returned (the response lists their names). `setupSecrets` (a private registry token) go to the setup command only. `testSecrets` go to every check (setup's baseline run, the agent's sandbox and verification) as environment variables. The agent can read those, so use test-grade values only. Neither kind is kept in the environment snapshot, both are masked in check output, and a change that contains one is rejected.

**Repository execution**
- Verification runs in the repository's image with `--network none` and CPU/memory/PID limits. Only the setup step has network, and it never gets the GitHub token.
- Generated file writes reject `.git` paths and any path through a symlink.
- Diff review rejects added secrets (GitHub, OpenAI, AWS, Google, Slack tokens, credentials in URLs).
- Publishing never pushes the verification workspace: it clones fresh at the recorded base SHA, applies only the approved diff, and commits and pushes with git hooks disabled.
- The GitHub token travels as an HTTP header from the container's environment, only to `https://github.com/`. It never appears in `.git/config` or on the docker command line. Git may use HTTPS only, so a submodule URL cannot use `file://`, ssh or other transports.
- Only **draft** pull requests are created. Nothing is merged or deployed.

**Outbound HTTP**
- HTTP connector calls are denied unless the hostname is in `MCP_HTTP_ALLOWED_HOSTS`. Redirects and URL credentials are rejected. Private IPs also need `MCP_HTTP_ALLOW_PRIVATE_IPS=true`.

**LLM output**
- Responses that hit `LLM_MAX_OUTPUT_TOKENS`, are blocked, or are empty raise an error instead of being parsed as partial output.
