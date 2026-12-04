# Git Deploy

A lightweight, self-hosted Git watcher and Docker Compose deployment dashboard. Add a repository, clone a branch, and deploy it manually once; Git Deploy then polls that branch and redeploys when it advances.

> **Administrator access only.** An authenticated administrator can run arbitrary shell commands and control Docker on the host. Docker socket access is effectively host-root access. Do not expose this service directly to the internet or use it for untrusted users, repositories, or scripts. See [deployment and security](DEPLOYMENT.md) before installing.

## What it does

- **Ask Claude** (optional): set `ANTHROPIC_API_KEY` and each repository card gets an **Ask Claude** button. Claude investigates a failing deployment or a crashing container with read-only tools (activity log, container status and logs, inspect summary, Compose configuration, tracked files), explains the cause, and suggests fixes as buttons (redeploy, pull, restart or start a container, set the file owner). Nothing runs until you confirm it. Secret values are masked before anything is sent to the Anthropic API. See [Ask Claude](docs/CLAUDE-ASSISTANT.md).
- **Automatic permissions** (on by default): before each deployment, every writable mount of a non-root service (named volumes and bind mounts inside the clone) is given to the user that service runs as, so apps can write their data, config and secrets. The Activity log shows what changed or was skipped.
- Paste a `.env` when adding a repository; **Containers** (logs, restart, console) is on the card itself, even after a failed deploy; card logs have **Clear** and **Auto-scroll**.
- Light and dark themes with selectable accent colors, repository filters and status colors, collapsible repository cards, a developer guide, and a centralized activity feed. Cards start collapsed; display preferences are saved in the browser's local storage across reloads and logouts.
- Expand a repository card for Pull, Deploy or Redeploy. **Pull** runs `git pull --ff-only` only; it does not rebuild or restart containers, and a watched repository deploys the pulled commit on its next check; other operations, including settings, environment editing, containers and removal, are under **More actions**. Each card has a collapsible **Activity** log that opens by itself when an operation starts and follows command output live.
- Clone HTTPS or `ssh://` repositories, select a branch (default `main`), and manually deploy.
- For a deployment, run `git pull --ff-only origin <branch>`, `docker compose up -d --build`, an optional pre-deploy script (before the build) and custom script (after Compose starts) of safe commands, `docker compose ps`, and `docker compose logs --tail=100` (all services).
- After the first successful deployment, **Redeploy** additionally passes `--force-recreate`; automatic updates retain the normal Compose behavior.
- **View page** opens a chooser using the repository `.env` `DOMAIN`, or its published TCP ports if no domain is set.
- Poll deployed repositories for changes, deploy fast-forward updates, and pause or resume watching. A repository is not automatically deployed until its first manual deployment succeeds.
- Show Git Deploy process and configured Docker host summaries on the dashboard, per-container summaries on repository cards (including when collapsed), and detailed bars for all three on the metrics page; persist deployment state and recent activity across restarts.
- **Images** page lists every image on the Docker host with its tag, size, age and the containers using it. Select unused images and remove them to free disk space; images used by any container are protected, and removal needs the usual confirmation.
- Show disk usage and capacity of the host disk holding the data folder (and any `DISK_PATHS`), plus Docker's storage (images, containers, volumes, build cache, reclaimable space) on the metrics page and a Disk summary card.
- Graph recent CPU, memory, container network and block I/O rates in the current browser session. Manage containers belonging to deployed repositories, including lifecycle actions, logs, inspect and process lists, and an in-browser **Console** (bash, or sh when bash is missing) as the container's user or as root.
- Choose one, two, or three repository, container-card, and graph columns. Container metrics cards start collapsed; expand them for details and use the graph buttons to show or hide CPU, memory, network, or disk I/O graphs. Layout, visibility and expansion choices are saved in local storage on this browser.
- Repository cards use an icon found in the clone, or a default icon. Discovery checks `favicon.ico`, `favicon.png`, `icon.png`, `logo.png`, `favicon.svg`, `icon.svg`, and `logo.svg` in the repository root, `public`, `static`, `assets`, `public/assets`, `src/assets`, and `app`. Only regular files up to 128 KiB are used; symlinks are ignored.
- Sensitive actions (deploy, delete, container stop/kill/restart/pause, consoles, script and permission changes) ask for confirmation. Signing in needs an authenticator code; while you stay active, actions need no further code. After 15 minutes without activity (`IDLE_TIMEOUT_MINUTES`), or when the tab stays hidden or closed that long, the session ends and the next sign-in needs a new code.
- Use a managed HTTPS token or generate an SSH deploy key for a private repository.
- Set a per-repository file owner (`UID:GID`) and writable folders so deployed non-root containers can write to bind-mounted folders; applied before each Compose run.
- Edit a repository's root `.env` after cloning, before or between deployments.
- Remove a repository and its clone, with optional Compose service and locally built image cleanup.

## Screenshots

These screenshots use example repositories and simulated container data; they do not represent real deployments.

| Workspace | Operations |
| --- | --- |
| ![Repository dashboard](docs/screenshots/dashboard.png) | ![Add a repository](docs/screenshots/add-repository.png) |
| Repository dashboard, status filters and actions | Connect a repository and configure Git authentication |
| ![System metrics](docs/screenshots/metrics.png) | ![Container management](docs/screenshots/containers.png) |
| System and container metrics | Container inspection, logs and lifecycle controls |
| ![Activity feed](docs/screenshots/activity.png) | ![Environment editor](docs/screenshots/environment.png) |
| Deployment activity | Repository environment editor |
| ![Developer guide](docs/screenshots/guide.png) | ![Repository settings](docs/screenshots/settings.png) |
| Built-in deployment guide | Repository script and credential settings |
| ![Token unlock](docs/screenshots/login.png) | ![Authenticator unlock](docs/screenshots/authenticator-login.png) |
| Workspace unlock before enrollment | Workspace unlock after enrollment |
| ![Sensitive action confirmation](docs/screenshots/action-confirmation.png) | |
| Fresh-code confirmation for protected actions | |

## Quick start

Requirements: Node.js 20.6+, Git, Docker with the Compose plugin, and permissions to use the Docker daemon. Set `DEPLOY_TOKEN` in `.env` (or in the shell environment) on the machine where the containers should run, then start the app:

```sh
npm start
```

Open <http://127.0.0.1:3000> and unlock the workspace with the deployment token. On the deployment host, run `node --env-file=.env auth-admin.js setup` in an interactive terminal and scan the QR code with an authenticator app (or enter the displayed key manually). Enrollment invalidates token-only sessions; after confirming the code, wait for the next code and sign in using the authenticator code alone. Select **Add repository**, supply the clone URL and branch, optionally paste the project's `.env` and a custom script, and wait for cloning to finish (the `.env` is saved as soon as the clone exists). Select **Deploy** and confirm to perform the first deployment; the card's **Activity** log opens and shows the output live. Thereafter the watcher checks for changes every 60 seconds by default.

Before enrollment, token-only login grants administrative access, but manual deployment, repository deletion, and protected container actions are blocked. After enrollment, authenticator-only login is **single-factor authentication**, not two-factor authentication; protect the authenticator and use additional access controls such as a VPN or HTTPS proxy. See [deployment and security](DEPLOYMENT.md).

For running the application itself in Docker, private repositories, configuration, troubleshooting, and security details, see [DEPLOYMENT.md](DEPLOYMENT.md).

## Configuration

| Environment variable | Default | Description |
| --- | --- | --- |
| `DEPLOY_TOKEN` | required | Shared administrator token, at least 16 characters; use a long random value. |
| `HOST` | `127.0.0.1` | HTTP listen address. The supplied container sets this to `0.0.0.0`. |
| `PORT` | `3000` | HTTP listen port. |
| `DATA_DIR` | `./data` | Persistent state and repository clones. |
| `POLL_INTERVAL_SECONDS` | `60` | Poll interval, integer of at least 10 seconds. |
| `IDLE_TIMEOUT_MINUTES` | `15` | Sign out authenticator sessions after this many minutes without activity. |
| `SCRIPT_NODE_IMAGE` | `node:22-alpine` | Image for `node <file>` and `npm ci` lines in custom scripts. |
| `DISK_PATHS` | unset | Extra absolute folders (comma-separated, mounted into the container) whose disk usage and capacity the metrics page shows, besides the data folder. |
| `HOST_PROC_DIR` | unset | Path to the local Docker host's proc filesystem for host CPU and memory metrics; see deployment instructions. |
| `ANTHROPIC_API_KEY` | unset | Enables **Ask Claude**. Removed from Git Deploy's environment at startup, so no git, Docker or project process inherits it. |
| `CLAUDE_MODEL` | `claude-opus-5-5` | Claude model used by Ask Claude. |
| `CLAUDE_EFFORT` | `high` | Claude effort level: `low`, `medium`, `high`, `xhigh` or `max`. Higher is more thorough and uses more tokens. |

Run the focused tests with `npm test`. They use temporary Git and Docker stand-ins and do not deploy containers.

## Code organization

The server entry point initializes state and wires the HTTP server, API router, endpoint handlers, session service, repository operations, command runner, validation, and metrics services in `lib/`. Ask Claude lives in `lib/assistant.js` (conversation and tool loop), `lib/assistant-tools.js` (read-only tools and secret masking) and `lib/assistant-routes.js`, with the chat panel in `public/assistant.js`; [docs/CLAUDE-ASSISTANT.md](docs/CLAUDE-ASSISTANT.md) explains the design. The browser interface lives in `public/`, with metrics and container management in separate modules; authenticator provisioning and TOTP helpers remain separate from the server.

## Behavior and limitations

- One operation per repository runs at a time; different repositories can deploy concurrently. Run only one Git Deploy instance against a data directory.
- Failed clones can be removed and re-added. A failed check or deployment stops automatic checks for that repository; inspect **Activity**, fix the cause, and deploy manually to resume. Interrupted operations are marked as errors on restart. A non-fast-forward remote change requires manual resolution.
- **Git console** (More actions): when `git pull --ff-only` fails because the clone has diverged from the remote (local commits, a force-pushed branch, or files changed in the clone), run `git merge --no-ff origin/<branch>`, `git rebase`, or **Clean & re-pull** (discards local changes and commits; ignored files such as `.env` stay). Only allowlisted git commands are accepted; see `lib/safe-git.js`.
- The **pre-deploy script** (Settings) follows the same rules and runs after the pull, before `docker compose up --build`.
- The custom script runs **after** Compose starts and is limited to safe commands, one per line: `docker compose exec <service> …`, `docker compose run --rm <service> …`, `docker compose restart [service…]`, `node <file>.js [args…]`, `npm ci`, `echo` and `sleep`. `node` and `npm ci` run the repository's own file in a throwaway Node container (`SCRIPT_NODE_IMAGE`, default `node:22-alpine`) that sees only the clone at `/work`, with all capabilities dropped; files they write stay in the clone. Commands run without a shell, never inside Git Deploy, so pipes, redirects, variables and chaining are rejected when the script is saved. Scripts saved before this rule fail the deployment until edited. Changing a script asks for confirmation, and a script is refused if the project's Compose name resolves to Git Deploy's own. Commands receive no input (stdin) and the whole script stops after 60 minutes. A failure marks the deployment as failed, but does not roll back containers. Each command has a 15-minute timeout. Project Compose files must be in the repository root.
- The deployed count means a deployment previously succeeded, not that containers are currently healthy. This is not a full container management system or a substitute for backups and monitoring.
- Cards highlight rebuilding, paused, and recently pulled (60 seconds) states. The latest 200 activity chunks and the most recent 40,000 characters per repository are persisted; this feed is not a tamper-proof audit log.
- Removal only runs Compose cleanup when explicitly selected; `docker compose down --rmi local` can affect other deployments sharing a project name or built image. Volumes are not deleted.
- Managed tokens and unencrypted SSH private keys are stored in the protected data directory, not in a dedicated secret manager. Logs and scripts may contain sensitive information; do not print secrets. There is no multi-user access control, audit log, deployment queue, rollback, webhook, or container health monitoring yet.
- Repository `.env` files are stored unencrypted in the managed clone. The editor will not overwrite a Git-tracked `.env`; keep it ignored by Git. Changes take effect on the next deployment. See [deployment and security](DEPLOYMENT.md#repository-environment-files).

## Suggested next steps

Consider backups and a recovery plan, off-host health monitoring and notifications, deployment approvals, per-user permissions and an audit log, secret management, and rollback/version selection before relying on this for critical workloads. Webhooks could replace polling where network and authentication requirements permit.
