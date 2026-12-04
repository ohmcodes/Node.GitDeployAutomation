# Changelog

## Unreleased

### Fixed
- **`pthread_create failed: Resource temporarily unavailable` on container metrics (and Git failures)**: metrics ran `docker compose ps`/`docker stats` with a 15-minute timeout and no sharing between requests, so a slow Docker daemon let processes pile up until the container hit its thread/process limit. Metrics commands now time out after 10 s, concurrent requests share one in-flight collection, and the Compose service runs with `init: true` so exited children are reaped.
- **Automatic permissions did nothing for hardened services** (`cap_drop: ALL`, as in CronDNS): the one-off `chown` container inherited the dropped capabilities, so even root could not change owners, and the app still failed with `EACCES` (for example on `/data/secrets.json`). The `chown` container now adds back only `CHOWN`, `FOWNER`, `DAC_OVERRIDE` and `DAC_READ_SEARCH` for that single command; the service itself is unchanged.
- Writable bind mounts from host paths outside the repository are now named in the Activity log instead of being skipped silently.

### Security
- `ANTHROPIC_*` variables are removed from Git Deploy's environment at startup and from every child process environment, like `DEPLOY_TOKEN`.

### Added
- **Clear build cache** button on the Images page (`docker builder prune -a -f`): deletes unused build cache and reports the space reclaimed. Needs the usual confirmation.
- **Remove old images after deploy** (Settings, per repository, off by default): remembers the images the Compose project was running, and after a successful deploy removes those that are now untagged and unused, so disk space is not lost on every update. Only that project's previous images are considered; nothing is forced. Changing the option needs the usual confirmation. See `lib/image-cleanup.js`.
- **Images page** (sidebar → Images): lists every image on the Docker host with its tag, size, age and the containers using it, like Portainer. Filter by All / Unused / In use / Untagged, **Select unused**, then **Remove selected** to free disk space. Removal needs the usual authenticator confirmation, runs `docker image rm` without `--force`, removes tagged rows by tag so other tags survive, and refuses images used by any container (running or stopped). See `lib/image-routes.js`.
- **`git lfs pull`** in the Git console (and `git-lfs` in the Docker image), so repositories that store assets in Git LFS can download them.
- **Metrics on/off switch** on the System metrics page (saved per browser); when off, no metrics requests are made.
- **Git console** (More actions → Git console): run allowlisted git commands in a repository's clone when a pull is stuck, with presets for Status, Merge (`--no-ff`), Rebase, Abort and **Clean & re-pull** (`fetch`, `reset --hard origin/<branch>`, `clean -fd`). Allowed: status, log, diff, fetch, pull, merge, rebase, reset, clean (`-f -d -n`, never `-x`, which would delete `.env`), stash, `cherry-pick --abort`, `revert --abort`. No shell; hooks, editors and pagers are disabled; needs the usual confirmation; output goes to the Activity log. See `lib/safe-git.js`.
- **Pre-deploy script** (Settings): same safe commands as the custom script, run after the pull and before `docker compose up --build`. Use `npm ci` and `node scripts/...` to generate files the image build needs. The existing custom script still runs after Compose starts.
- **Disk usage and capacity** on System metrics: a Disk summary card and a Storage panel with used / free / total for the host disk holding the data folder (plus `DISK_PATHS`), and Docker storage from `docker system df` (images, containers, volumes, build cache, reclaimable), refreshed in the background every 5 minutes.
- **`node <file>.js [args]` and `npm ci` in custom scripts**: run the repository's own Node scripts (for example `node scripts/build-sheets.js`) in a throwaway `node:22-alpine` container (`SCRIPT_NODE_IMAGE`) that sees only the clone at `/work`, with all capabilities dropped and `no-new-privileges`. The path must be a `.js`/`.mjs`/`.cjs` file inside the repository; `node -e`, absolute paths and `..` are rejected.
- **Ask Claude** (optional, set `ANTHROPIC_API_KEY`): a chat panel on each repository card. Claude (default `claude-opus-5-5`, `CLAUDE_MODEL` / `CLAUDE_EFFORT`) investigates with read-only tools (activity log, containers, container logs, inspect summary, Compose configuration, tracked files) and suggests fixes as buttons: Redeploy, Pull, Restart/Start container, Set file owner. Suggestions run only through the existing endpoints and confirmations. Secret values are masked before anything is sent; starting a conversation asks for confirmation. Uses the Messages API with server-side refusal fallbacks. See `docs/CLAUDE-ASSISTANT.md`.
- **Automatic permissions** (default on): before each deploy, writable mounts (named volumes, bind mounts inside the clone) of every non-root service are given to the user that service runs as, using one-off containers of that service. Manual File owner moved to Settings → Advanced.
- **.env field** when adding a repository, saved as soon as the clone exists.
- **Containers** button on the card itself, available even after a failed deploy.
- Card log **Clear** and **Auto-scroll** controls; "More actions" is now a dropdown menu.
- `IDLE_TIMEOUT_MINUTES` (default 15).
- Collapsible **Activity** log inside each repository card, replacing the popup. It opens by itself when an operation starts (the card expands for your own Deploy, Pull or clone), streams command output live, and keeps your scroll position. The dashboard polls every second while something runs.
- **Pull** button on repository cards: runs `git pull --ff-only` without rebuilding or restarting containers. A watched, deployed repository deploys the pulled commit on its next check.
- **Console** and **Root console** for running containers: an in-browser terminal (xterm.js) running bash or sh, over a WebSocket opened with a single-use ticket after a fresh authenticator code.
- Per-repository **File owner** (`UID:GID`) and **Writable folders**: before each `docker compose up`, the listed folders are created if missing and given to the deployed containers' user (symlink-safe; refuses folders holding Compose files or Dockerfiles). Fixes `EACCES` when apps write into bind-mounted folders. Changing it needs a fresh authenticator code.
- Project `CLAUDE.md` with Node.js project conventions.

### Changed
- **Sign-in and confirmations:** after signing in with the authenticator, sensitive actions ask only "Are you sure?" (no code). After 15 minutes without activity, or with the tab hidden or closed, the session ends and the next sign-in needs a new code. Codes sent with actions are still verified.
- **Custom scripts are restricted to safe commands**: `docker compose exec <service> …`, `docker compose run --rm <service> …`, `docker compose restart [service…]`, `echo`, `sleep`. They run without a shell inside the project's containers, never in Git Deploy. Unsafe scripts are rejected on save; previously saved ones fail the deployment with the line to fix. Changing a script needs a fresh authenticator code. A script is refused if the Compose project resolves to Git Deploy's own (for example via `COMPOSE_PROJECT_NAME` in `.env`). Commands get no stdin, and a script stops after 60 minutes.
- The Content Security Policy allows inline styles (`style-src 'unsafe-inline'`), which the terminal emulator needs. Scripts are still restricted to the same origin.
- New dependencies: `ws`, `@xterm/xterm`, `@xterm/addon-fit`.
