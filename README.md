<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <img src="docs/assets/logo.svg" alt="Tickwright logo: a try-square forming a check mark" width="96" height="96">
  </picture>
</p>

# Tickwright

**Label a ticket, approve the plan, get a tested draft pull request.**

Tickwright is a self-hosted AI coding agent. It picks up a ticket from Trello or GitHub Issues, plans the change, edits the code in an isolated Docker workspace, proves it with your repository's own checks, and opens a **draft** pull request on GitHub.

- **You stay in control.** A person approves the plan, then the exact diff. Nothing is merged for you.
- **Your code's own checks decide.** Verification runs in a fresh container with no network.
- **No per-language plugins.** The environment comes from your configuration, your devcontainer, or a proposal you approve once.
- **Bring your own model.** Gemini, Anthropic, or any OpenAI-compatible API, set by configuration.

**Quick introduction (76 s):**

https://github.com/user-attachments/assets/ccbb99cc-d576-46e6-b595-151e400c1743

## A real run

The ticket: [say what a valid submissionId looks like when one is rejected](https://github.com/zack10/dynamic-csv-batch-processor/issues/61), on a separate Java project. The agent wrote a plan, which also named the one existing test line that had to change:

<img src="docs/assets/run-plan.png" alt="The plan on the web page: a summary, what the change should do, and the files it expects to change" width="900">

After approval it made the change, the checks and the reviewer passed, and it showed the diff before pushing anything:

<img src="docs/assets/run-diff.png" alt="The diff on the web page, with the checks and the reviewer's verdict beside it" width="900">

[The pull request](https://github.com/zack10/dynamic-csv-batch-processor/pull/62) was merged unchanged. It is a small ticket, chosen because you can read all of it in a minute.

## Quick start

Requirements: Node.js 20 LTS or newer, and Docker Desktop with Compose.

```powershell
Copy-Item .env.example .env.local
# Set ENCRYPTION_KEY (64 hex chars) and provider credentials in .env.local.
# Either set API_AUTH_TOKEN, or AUTH_DISABLED=true for local-only development.
docker-compose up -d            # Postgres on :15432, RabbitMQ on :15673 (UI on :25672)
npm install
npm run prisma:migrate:local
npm run dev:local               # API on http://localhost:3001
```

Check it is up:

```powershell
curl.exe http://localhost:3001/health
# {"status":"healthy","version":"0.1.0","checks":{"database":"ok","rabbitmq":"ok"}}
```

### Watch runs in the browser

A local page lists the runs and shows each one's steps, tool calls and diff. On a run waiting for you it can approve the plan or the change, ask for changes, or reject the run: the same decisions as replying on the ticket.

```powershell
cd web
Copy-Item .env.example .env.local   # set TICKWRIGHT_API_TOKEN to the API's API_AUTH_TOKEN
npm install
npm run dev                         # http://localhost:5180
```

The production stack (`docker-compose.prod.yml`) serves the same page by itself at http://localhost:5180, on this machine only, with the token from `.env.prod`.

The token stays in the local server that serves the page; the browser never receives it. Keep the page on your own machine: there are no users or roles yet.

If your database was created earlier with `prisma db push`, `prisma migrate dev` will offer to reset it, which deletes all data. Don't accept. If the schema already matches the init migration, baseline it instead:

```powershell
npx dotenv -e .env.local -- npx prisma migrate resolve --applied 20260620000000_init
npx dotenv -e .env.local -- npx prisma migrate deploy
```

Use migrations (not `db push`) from then on.

To run it as a service instead, with its own database, queue and web page, see [running the production version](docs/guides/PRODUCTION_RUN.md).

## Documentation

| Page | What is in it |
| --- | --- |
| [Setup and troubleshooting](docs/guides/SETUP.md) | Connecting GitHub, Trello or GitHub Issues, and an agent |
| [How it works](docs/guides/HOW_IT_WORKS.md) | Architecture, the ticket-to-PR flow, messaging, data model, code layout |
| [Repository environment](docs/guides/ENVIRONMENT.md) | Images, setup, checks, services and discovery |
| [Security model](docs/guides/SECURITY_MODEL.md) | Auth, secrets, sandboxing, publishing |
| [API and configuration](docs/guides/API_AND_CONFIGURATION.md) | Endpoints, environment variables, model providers |
| [Testing](docs/guides/TESTING.md) | Unit and end-to-end tests, the coding benchmark |
| [Changelog](CHANGELOG.md) | What changed in each version |
| [Roadmap](docs/plans/AGENTIC_ROADMAP.md) | The plan and every known limitation |

It is built with Express, TypeScript, PostgreSQL + Prisma, RabbitMQ and LangGraph. A second, simpler [task pipeline](docs/guides/HOW_IT_WORKS.md#task-pipeline) queues a task for an LLM agent and returns structured output.

## Known limits

- **GitHub is the only code host**, and Trello and GitHub Issues the only trackers.
- **Any language, still being proven.** The benchmark covers Node, Python and Go; other stacks have had far fewer runs.
- **Vague tickets can still get a wrong fix.** That is what the plan and diff approvals are for.
- **One user.** There are no accounts or roles yet; keep the web page on your own machine.

The full list is under [known limits](docs/guides/HOW_IT_WORKS.md#known-limits).

## License

Tickwright is licensed under the [Apache License 2.0](LICENSE).
