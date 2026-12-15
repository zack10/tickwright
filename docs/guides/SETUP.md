# Setup and troubleshooting

## Setting up the Trello → GitHub workflow

The web page (`#/setup/github`) does steps 1 and 2: it creates the app or takes the ID and key of yours, and connects repositories. An app set in the environment wins over one stored by the page. `#/setup/tickets` does step 3 (Trello or GitHub Issues) in the chosen repository's project; for a new repository add the model (step 4) on `#/setup/model` first.

**Trello on the page.** Create a Power-Up at `https://trello.com/apps/admin` and generate an API key on its **Trello Auth** tab. On the same tab, add the page's address under **Allowed origins**, exactly as the form shows it (for example `http://localhost:5180`: `http`, no `/` at the end; `localhost` and `127.0.0.1` are different addresses), and save. In the form, paste the key, press **Continue**, then **Connect Trello**, and allow access in Trello's popup: the token fills itself in. Without the allowed origin, use "Get a token to paste" instead.

By hand:

1. **GitHub App**: create one with *Contents* and *Pull requests* read/write, install it on the target repository, and set `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` (PEM on one line with `\n`).
2. **Repository record**: `POST /api/repositories` with owner, name and installation ID. Its environment can be set in `verificationConfig`, or left to discovery and approved once (see [Repository environment](ENVIRONMENT.md)).
3. **Trello integration**: `POST /api/integrations` with `type: "TRELLO"` and config `apiKey`, `token`, `boardId`, `eligibleLabel`, `eligibleLists` (the names of the lists whose cards are ready for the agent, e.g. `["Ready for Agent"]`), `repositoryId`. Change settings later with `PATCH /api/integrations/:id` and `{"config": {...}}`.
   **Or GitHub Issues instead of Trello**: give the GitHub App *Issues* read/write too (and accept the new permission on the installation), then `POST /api/integrations` with `type: "GITHUB_ISSUES"` and config `installationId`, `owner`, `repo` (whose issues are the tickets), `eligibleLabel`, `repositoryId` and `approvers` (GitHub logins that may decide on the issue). Open issues with the label are picked up. An issue is planned again when its title or body changes, not when it is relabelled. Merging the pull request into the default branch closes the issue.
4. **Agent**: `POST /api/agents` in the same project with `provider`, `model` and `config.apiKey`. The run uses the project's first agent.
5. Label a card in a ready list, then wait for the poller or call `POST /api/integrations/:id/sync`.
6. Approve the plan and then the diff:

```json
{ "approved": true, "snapshotHash": "<64-char hex from the pending approval>", "comment": "optional" }
```

Take `snapshotHash` from the pending approval in `GET /api/executions/:id`. A mismatched hash, or an approval that was already decided, returns `409`.

Docker Desktop must be running before an approved plan can execute. The repository can be in any language: its environment and checks come from its configuration, its devcontainer or discovery (see [Repository environment](ENVIRONMENT.md)).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `prisma migrate dev` wants to reset the `public` schema | The DB was created with `db push`. Baseline it (see [Quick start](../../README.md#quick-start)); don't reset. |
| `/health` shows `rabbitmq: error` | Compose isn't running, or another service holds the port. `docker-compose up -d`; AMQP is remapped to `15673` to avoid Windows conflicts. |
| Every request returns `401` | No `API_AUTH_TOKEN` configured. Set it, or `AUTH_DISABLED=true` locally. |
| Execution `FAILED` with a Docker error | Docker Desktop isn't running, or the image pull failed. The error includes the exit code and stderr/stdout tails. |
| Execution `FAILED` with an LLM `429` | Rate limit or quota. Short limits are retried automatically; "no credits" or a daily free-tier quota fail fast. Add credits, wait for the reset, or switch model (free-tier quotas are per model). |
| Execution `BLOCKED` | Three attempts failed verification or review. `GET /api/executions/:id` shows each attempt's error and the events. |
| Approval returns `409` | The `snapshotHash` is stale or the approval was already decided. Re-read the execution and use the pending approval's hash. |
| Trello's popup says "Invalid return_url" | The page's address is not under **Allowed origins** of the Power-Up the key belongs to, or differs from it (`localhost` vs `127.0.0.1`, a trailing `/`, `https`). Add it exactly as the form shows it, save, and press Connect again. |
| A message never seems to run | Check the `*.dead` queues in the RabbitMQ UI and the execution's `lastError`. |
