# Web setup: design

Status: approved 2026-12-14; all 5 steps built (the daily token limit stays in the configuration: `LLM_DAILY_TOKEN_LIMIT`). Screens: the "Tickwright web setup" design canvas.

## Goal

A new user starts one command, opens the page and finishes four steps, without editing `.env.prod` by hand or calling the API.

## Screens

| Screen | Route | What it does |
| --- | --- | --- |
| Get started | `#/setup` (opens by itself while anything is missing) | The four steps and which are done |
| Projects | `#/setup/projects` | Every project with its name, repositories, model (provider, API key, check the key, pick a model) and tokens this month, with a monthly allowance or a limit per run; New project, and deleting an empty one; moving a repository to another project; the limit of a day, read only |
| Connect GitHub | `#/setup/github` | Create the GitHub App, install it, pick repositories and, with several projects, the one they join (`#/setup/github/<project>` chooses it beforehand) |
| Tickets | `#/setup/tickets` | GitHub Issues or Trello, label, approvers |
| Repositories | `#/repositories` (new menu item) | Each repository: ticket source, state, environment approval, reconnect |

## What exists and what is new

| Step | Exists today | New |
| --- | --- | --- |
| Start | `docker-compose.prod.yml` | A setup script that writes `.env.prod` with random passwords, `API_AUTH_TOKEN` and `ENCRYPTION_KEY`; never overwrites an existing file. GitHub and model keys no longer required in it |
| Model | `POST /api/agents` (key stored encrypted), `GET /api/llm/providers`, `GET /api/llm/models`, `POST /api/llm/discover` | A default project created on first use; the screen |
| GitHub | `POST /api/repositories`; App ID and private key from the environment | The App ID and private key stored encrypted in the database (the environment still wins); the app manifest flow; a list of the installation's repositories |
| Tickets | `POST /api/integrations`, each adapter's `configSchema`, `PATCH` for changes | Reading a tracker's choices (Trello boards, labels, lists) through the adapter interface |
| Repositories | `GET /api/repositories`, `GET /api/integrations`, `POST /api/repositories/:id/environment/approve` | The screen |

Vendor calls stay in the adapters. The page asks an adapter what it needs and what there is to choose, so a new tracker or code host adds no page logic of its own where a form is enough.

## Security

Today the web server passes on reads and one write, an approval decision. This adds writes that carry secrets.

- Each new write is allowlisted by path in `web/relay.ts`, same origin and JSON only, with a size limit.
- Secrets are write-only: stored encrypted, never returned; the page shows only that one is set.
- Changing where the agent works or which key it uses is as powerful as approving a change. It stays on `127.0.0.1`; there are still no users or roles (roadmap limitation 41).
- Base URLs of model providers still come only from configuration, so the page cannot send a key to a host of its choosing.

## Order of work (one PR each)

1. Setup script and the Get started screen.
2. Add a model.
3. Connect GitHub.
4. Tickets: GitHub Issues, then Trello.
5. Repositories menu.

The agent's prompts and tools do not change, so no benchmark run is needed. A change to how keys are read by a run would be covered by `npm run test:pipeline`.

## Not in this design

Users and roles, sharing the page beyond this machine, Trello OAuth, other code hosts, Windows without WSL.

## To confirm while building

- GitHub's app manifest flow accepts a redirect to a page on `localhost`: confirmed 2026-12-14 on an empty install (app created, stored, one repository connected).
- The permission list on the screen against what the code calls: confirmed 2026-12-14 (`APP_PERMISSIONS` in `integrations/githubAppSetup.ts`; `actions: read` is for job logs, commit statuses are not read).
- How a Trello API key is obtained: confirmed 2026-12-15 from Atlassian's REST guides (a Power-Up's Trello Auth tab at `trello.com/apps/admin`, then `trello.com/1/authorize` for a token).
