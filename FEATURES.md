# Features

A short index of what Git Deploy does. Details live in [README.md](README.md) and [DEPLOYMENT.md](DEPLOYMENT.md).

## Repositories and deployment
- Clone HTTPS (managed token) or `ssh://` (generated deploy key) repositories on any branch.
- Git console: allowlisted git commands (merge --no-ff, rebase, reset, clean, stash, lfs pull...) in the clone, plus a one-click Clean & re-pull.
- Deploy: `git pull --ff-only`, optional pre-deploy script, `docker compose up -d --build` (Redeploy adds `--force-recreate`), optional safe custom script (Compose exec/run/restart, or `node <file>` / `npm ci` in a throwaway Node container), then `compose ps` and `logs`.
- **Pull** without rebuilding; a watcher polls deployed repositories and deploys fast-forward changes.
- Per-repository `.env` editor (also pasted when adding a repository).
- Live, collapsible **Activity** log per card, plus a centralized activity feed.
- Optional per-repository **Remove old images after deploy** (Settings) frees the previous build's untagged images after each successful deploy.
- Remove a repository, optionally with Compose services and locally built images.

## Permissions for deployed containers
- **Automatic permissions** (default on): writable mounts of non-root services are given to the service's user before each deploy, also for hardened services (`cap_drop: ALL`).
- Manual **File owner** (`UID:GID`) and **Writable folders** in Settings → Advanced.

## Containers
- Containers panel: status, logs, inspect, processes, start/stop/kill/restart/pause/resume.
- In-browser **Console** and **Root console** (bash or sh).
- Per-container and host metrics with graphs. A **Metrics On/Off** switch (per browser) stops all metrics requests; metrics commands time out after 10 s and overlapping requests share one collection, so a slow Docker daemon cannot pile up processes.
- **Images** page: list all Docker images, see which are unused, and remove selected ones (confirmation required; images used by containers are protected), filter by All / Unused / In use / Untagged, and clear unused Docker build cache with one button.
- Disk usage and capacity (data folder's host disk, `DISK_PATHS`) and Docker storage from `docker system df`.

## Ask Claude
- Optional debugging chat per repository (`ANTHROPIC_API_KEY`). Claude reads status, activity, container logs, inspect summaries, Compose config and tracked files with secrets masked, explains the cause, and suggests fixes you confirm. See [docs/CLAUDE-ASSISTANT.md](docs/CLAUDE-ASSISTANT.md).

## Security
- Authenticator (TOTP) sign-in; sensitive actions need confirmation; idle sign-out.
- `DEPLOY_TOKEN` and `ANTHROPIC_*` never reach child processes.

## Interface
- Themes and accent colors, filters, column layouts, collapsible cards; preferences saved in the browser.
