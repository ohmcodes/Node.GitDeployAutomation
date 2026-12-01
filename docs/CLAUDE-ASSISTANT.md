# Ask Claude

Ask Claude adds a debugging chat to every repository card. Claude reads what Git Deploy knows about the repository and its containers, explains why a deployment or container fails, and suggests fixes. Claude cannot change anything itself.

- [Using it](#using-it) (operators)
- [How it works and why](#how-it-works-and-why) (design guide)
- [Changing it](#changing-it) (developers)

## Using it

### Turn it on

1. Create an API key at the Anthropic Console.
2. Add it to Git Deploy's `.env`:
   ```
   ANTHROPIC_API_KEY=sk-ant-...
   # optional
   CLAUDE_MODEL=claude-opus-5-5
   CLAUDE_EFFORT=high
   ```
3. Restart Git Deploy (`docker compose up -d --build` for the supplied container).

Each card now shows an **Ask Claude** button. With no key set, the button is hidden and the API answers `503`.

### Ask a question

Open **Ask Claude** on the repository and describe the problem, for example:

- "The container keeps restarting since the last deploy. Why?"
- "Deploy failed at docker compose up, what do I change?"
- "The app can't write /data/secrets.json."

Starting a conversation asks for confirmation, because it sends this repository's logs and configuration (secrets masked) to the Anthropic API. Follow-up questions in the same conversation don't ask again. While Claude works, the panel shows which checks it ran (for example `container_logs (crondns)`).

### Suggestions

When Claude finds a fix Git Deploy can apply, it shows a button under its answer:

| Button | What runs | Confirmation |
| --- | --- | --- |
| Redeploy | Same as the card's **Redeploy** | Yes |
| Pull | Same as **Pull** | Yes (a simple yes/no; no authenticator code, as on the card) |
| Restart container *name* | Containers → restart | Yes |
| Start container *name* | Containers → start | Yes (a simple yes/no, as above) |
| Set file owner *UID:GID* on *folders* | Settings → Advanced → File owner and Writable folders | Yes |

Read the reason shown above each button before confirming. A button can be used once; if an answer fails partway, its suggestions stay visible and still ask for confirmation. Changes outside Git Deploy, such as editing the project's code or compose file, or a command on the host, are explained in the answer for you to do yourself.

### Limits

- Conversations live in memory for one hour (at most 20), belong to your browser session, and disappear when Git Deploy restarts. **New conversation** starts fresh.
- One answer runs at most 15 investigation steps, then asks you to continue.
- Usage is billed to the Anthropic account of the API key. `CLAUDE_EFFORT=medium` or `low` makes answers cheaper and less thorough.

## How it works and why

```
browser ──POST /api/repos/:id/assistant──▶ assistant-routes ──▶ assistant.send()
   ▲                                                              │ (background)
   └──GET …/assistant/:conversation (polled)◀── transcript ◀── runTurn(): Messages API ⇄ read-only tools
proposal button ──▶ existing endpoint (deploy / pull / containers / PATCH settings) + confirmation
```

### Decisions

**Claude proposes; the operator acts.** Git Deploy runs as root with the Docker socket, and Claude reads text the deployed project controls: its logs, files and container output. Any of that can contain instructions aimed at Claude (prompt injection). So Claude gets no tool that changes anything. `propose_action` only records a suggestion, and the browser runs it through the same endpoints and confirmations as the dashboard's own buttons. A successful injection can at most produce a visible suggestion.

**Files are read safely.** A deployed project can often write into its own clone (`.:/app`). A tracked folder could then be swapped for a symlink to Git Deploy's data, which holds other repositories' credentials. `read_repo_file` therefore refuses any symlink along the path, checks that the real path stays inside the clone, and reads through a descriptor opened with `O_NOFOLLOW`.

**No shell tool.** A "run a command" tool would make every injection a host compromise. The read-only tools cover what debugging a Compose deployment needs: status, activity log, container list, logs, an inspect summary and Compose config, and tracked files.

**Mask secrets before they leave.** Every tool output goes through `createRedactor` (`lib/assistant-tools.js`). It masks:

- exact values of secret-looking variables (`*SECRET*`, `*TOKEN*`, `*PASSWORD*`, `*_PASS`, `PWD`, `*_KEY`, `*AUTH*`, …) or generated-looking values from the repository `.env`, the Compose environment and the stored Git token
- passwords inside connection URLs (`postgres://user:[REDACTED]@db`)
- `NAME=value` pairs and `--flag value` arguments with secret-looking names
- bearer tokens and private key blocks
- Compose labels with secret-looking keys (for example basicauth users) and inline `configs` content
 Ordinary settings (`NODE_ENV=production`, `DATA_DIR=/data`) stay readable, because masking every value would hide the facts Claude needs. Compose environment values and `docker inspect` `Env` are reduced to names. `.env`, key files, `.git` and untracked files can't be read at all.

**The API key never reaches child processes.** `server.js` reads `ANTHROPIC_*` and deletes them from `process.env` before anything runs, and `childEnv()` strips them too. That's the same rule as `DEPLOY_TOKEN`.

**Messages API, run inside Git Deploy.** The tools need the local Docker socket and the clone, so the loop runs here (manual loop in `runTurn`). A hosted agent would still have to call back into Git Deploy for every tool, which adds parts without removing any.

**Append-only history.** Each conversation keeps the full API history in memory (assistant content including thinking and tool blocks, then tool results) and only appends. Current Claude models check that earlier turns come back unchanged. If a request fails, the history is cut back to before that question, which is a clean earlier state, never an edited one.

**Background turns and polling.** One answer can take a minute or more. Holding an HTTP request open that long breaks behind reverse proxies with short timeouts. The POST returns `202` at once, and the browser polls, which also lets the panel show steps live.

**Model and fallbacks.** Default `claude-opus-5-5`, effort `high`, because debugging is multi-step reasoning where thoroughness pays. Requests enable server-side refusal fallbacks (`fallbacks: "default"`), so a request declined by a safety classifier is retried on a fallback model. If the whole chain declines, the panel says so.

## Changing it

| File | Role |
| --- | --- |
| `lib/assistant-tools.js` | Tool definitions (JSON Schema), `runTool`, redaction helpers, Compose/inspect scrubbing |
| `lib/assistant.js` | System prompt, conversation store, `runTurn` loop, API error messages |
| `lib/assistant-routes.js` | HTTP endpoints and the confirmation on a new conversation |
| `public/assistant.js` | Chat panel, polling, safe text rendering, proposal buttons |
| `public/app.js` → `runProposal` | Maps a proposal to the existing endpoint and confirmation |
| `test/assistant.test.js` | Fake Claude client and fake git/docker; no network |

**Add a read-only tool:** add its definition to `TOOL_DEFINITIONS` and a branch in `runTool` that returns `{ output }`. Throw `Error` for bad input; the message goes back to Claude as `is_error`. Output is masked and cut to 20,000 characters for you. Add a test with a scripted `tool_use`.

**Add a proposal type:** add it to `ACTIONS`, validate its fields in `runTool`'s `propose_action` branch (resolve containers with `findContainer`, check owners and paths with the `file-owner` validators), and handle it in `runProposal`. Only map it to an endpoint that already enforces `auth.authorizeAction` when the action is sensitive. Never add a server-side path that executes a proposal directly.

**Prompt changes:** keep `SYSTEM_PROMPT` free of timestamps or per-request data so prompt caching keeps working. Repository details go in the first user message.

**Tests:** `npm test`. `fakeClient` returns scripted responses and records each request, so you can assert on what would have been sent (for example that a secret never appears).
