# Free Antigravity CLI

[![npm version](https://img.shields.io/npm/v/free-antigravity-cli.svg?style=flat-edge)](https://www.npmjs.com/package/free-antigravity-cli)
[![license](https://img.shields.io/github/license/vahapogut/free-antigravity-cli.svg?style=flat-edge)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/vahapogut/free-antigravity-cli.svg?style=flat-edge)](https://github.com/vahapogut/free-antigravity-cli/stargazers)

**Open Source Community Edition** — Wraps the official [Antigravity CLI](https://antigravity.google/cli) (`agy`) with custom AI model support.

Use **OpenAI, Anthropic, Ollama, OpenRouter, Google AI Studio, and any OpenAI-compatible provider** alongside Gemini models — all through the native `agy` CLI experience.

> **What "free" means:** the tool is open source and costs nothing. It does not come with free model access. Custom models use your own API key at your provider's prices, or a model you run yourself with Ollama. Gemini models use the quota of the Google account you are signed in with.

<p align="center">
  <img src="free-antigravity-image.png" alt="Free Antigravity CLI Demo" width="800"/>
</p>

<p align="center"><i>Use OpenAI, Claude, Llama and more inside the native agy CLI</i></p>


## Quick Links

* [How It Works](#how-it-works)
* [Quick Start](#quick-start)
* [Prerequisites](#prerequisites)
* [Commands](#commands)
* [Supported Providers](#supported-providers)
* [Installation](#installation)
* [Configuration](#configuration)
* [Technical Details](#technical-details)
* [Update Resilience](#update-resilience)
* [Development](#development)
* [Testing](#testing)
* [Troubleshooting](#troubleshooting)
* [FAQ](#faq)
* [Changelog](#changelog)
* [Security](#security)
* [Comparison](#comparison)
* [Contributing](#contributing)
* [Acknowledgments](#acknowledgments)
* [License](#license)


## How It Works

```
antigravity
  ├── Starts local proxy (port 50998)
  ├── Auto-patches agy.exe to route through proxy
  └── Delegates to agy CLI
        ├── Google models → daily-cloudcode-pa.googleapis.com (transparent)
        └── Custom models → injected by proxy into model list
```

The CLI is a thin wrapper: it starts a local HTTP proxy that intercepts `fetchAvailableModels` API calls, injects your custom model definitions, then hands off to the official `agy` CLI. You get the full native Antigravity CLI experience plus custom models.


## Quick Start

```bash
# 1. Install official Antigravity CLI first
curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd

# 2. Install Free Antigravity CLI
npm install -g free-antigravity-cli

# 3. Add your custom models
antigravity custom-models add

# 4. Start chatting (all models appear in agy's model selector)
antigravity
```


## Prerequisites

* **Node.js** >= 18
* **Official Antigravity CLI** (`agy`) installed at one of the default locations
* **Google Account Sign-In**: The CLI uses the desktop Antigravity app's authentication. You must be signed in to [Antigravity Desktop](https://antigravity.google) first. The CLI does not have its own login flow.
  * **Windows**: `%LOCALAPPDATA%\agy\bin\agy.exe`
  * **macOS**: `~/Library/Application Support/agy/bin/agy` or `~/.local/share/agy/bin/agy`
  * **Linux**: `~/.local/share/agy/bin/agy`
* **Custom Binary Path**: If you installed `agy` in a custom location, you can set the path using the `AGY_BIN` environment variable:
  ```bash
  export AGY_BIN="/path/to/custom/agy"
  ```
  If `AGY_BIN` names a file that does not exist, the CLI stops with an error. It does not look for another `agy`, so a typo never patches or starts a binary you did not choose.


## Commands

```
antigravity                              Start interactive chat (proxy + agy)
antigravity chat                         Same as above
antigravity custom-models list           List configured custom models
antigravity custom-models add            Add a new custom model (interactive wizard)
antigravity custom-models remove <name>  Remove a custom model
antigravity custom-models import         Import models from desktop Antigravity
antigravity restore                      Put the original agy binary back
antigravity configure                    Show configuration info
antigravity version                      Show version
antigravity help                         Show this help
```

`antigravity models list|add|remove|import` still works as the older name for `custom-models`.

### Options
* **`--verbose` / `--debug`**: Can be passed to any command to enable proxy request logging for troubleshooting. Credentials (the `Authorization` header, API keys) are not printed. While `agy` is on the terminal, the messages go to [`proxy.log`](#troubleshooting) instead.

Any arguments not listed above are passed directly to the `agy` CLI. That includes `agy`'s own `models` command: `antigravity models` lists the models agy sees, custom ones included. To pass an argument that the wrapper would otherwise handle itself, put it after `--`:

```bash
antigravity -- --help    # agy's help instead of the wrapper's
```


## Supported Providers

| Provider | CLI Value | Auth |
|---|---|---|
| **OpenAI** | `openai` | API Key (`sk-...`) |
| **Anthropic** | `anthropic` | API Key (`sk-ant-...`) |
| **Google AI Studio** | `google` | API Key (`AIza...`) |
| **Ollama (Local)** | `ollama` | None |
| **OpenRouter** | `openrouter` | API Key |
| **DeepSeek** | `deepseek` | API Key |
| **Groq** | `groq` | API Key |
| **Mistral** | `mistral` | API Key |
| **Cerebras** | `cerebras` | API Key |
| **Kimi (Moonshot)** | `kimi` | API Key |
| **Fireworks AI** | `fireworks` | API Key |
| **LM Studio (Local)** | `lmstudio` | None |
| **llama.cpp (Local)** | `llamacpp` | None |
| **NVIDIA NIM** | `nvidia` | API Key |
| **Custom (OpenAI-compatible)** | `custom` | API Key |


## Installation

### npm (Recommended)

```bash
npm install -g free-antigravity-cli
antigravity
```

### From Source

```bash
git clone https://github.com/vahapogut/free-antigravity-cli.git
cd free-antigravity-cli
npm install
npm run build
npm link
antigravity
```


## Configuration

Models are stored in `~/.free-antigravity/models.json`:

```json
{
  "models": [
    {
      "name": "models/gpt-4o",
      "displayName": "GPT-4o (OpenAI)",
      "provider": "openai",
      "apiKey": "sk-...",
      "apiUrl": "https://api.openai.com/v1/chat/completions",
      "externalModelName": "gpt-4o"
    },
    {
      "name": "models/claude-opus-4-7",
      "displayName": "Claude Opus 4.7",
      "provider": "anthropic",
      "apiKey": "sk-ant-...",
      "apiUrl": "https://api.anthropic.com/v1/messages",
      "externalModelName": "claude-opus-4-7"
    },
    {
      "name": "models/llama3",
      "displayName": "Llama 3 (Local)",
      "provider": "ollama",
      "apiKey": "none",
      "apiUrl": "http://localhost:11434/v1/chat/completions",
      "externalModelName": "llama3"
    }
  ]
}
```

A key you write into this file in clear text is encrypted the next time the CLI starts; saved keys look like `local-gcm:...`. See [How API Keys Are Protected](#how-api-keys-are-protected).

Optional per-model fields in `models.json`:

* **`reasoningEffort`** *(string, OpenAI-format providers only: `openai`, `custom`, `openrouter`, `ollama`, `groq`, etc.)*: Sets `reasoning_effort` on outgoing requests (e.g. `"low"`, `"medium"`, `"high"`). When active, `temperature` is omitted because reasoning backends reject custom sampling parameters; setting `"none"` sends `reasoning_effort: "none"` while keeping `temperature` intact. Setting `reasoningEffort` also appends `-<effort>` to the model's generated slug (`custom-<model>-<effort>`), so multiple effort variants of the same `externalModelName` stay distinct (and on `agy` 1.6.x, matching `-low`/`-medium`/`-high` slugs were observed to group under `agy`'s `/model` Effort slider). Leave unset to keep the existing slug and request shape unchanged.
* **`maxOutputTokens`** *(positive integer)*: When set, overrides the outgoing output token limit (`max_tokens` / `max_completion_tokens` on OpenAI-format providers, `max_tokens` on Anthropic, `generationConfig.maxOutputTokens` on Google) and the advertised `maxOutputTokens` in `fetchAvailableModels`. When omitted, `agy`'s limit is passed through unchanged.

Set `FREE_ANTIGRAVITY_HOME` to keep these files in a different directory.

### Subagent and Background Requests (`agent-models.json`)

agy spawns subagents and background turns that do not carry a model you picked.
On agy 1.5.x such a turn carries the **same** model id as your main session
(e.g. `gemini-4-neon-medium`) and is marked only by request labels
(`subagent_type`, `parent_cascade_id`); older agy used internal tier
identifiers (`gemini-4-hydrogen-tiered-high`), bare tier names (`flash`, `pro`,
`flash_lite`, `inherit`), or no model at all. Forwarded to Google, those
requests burn your Gemini quota and fail with `429 RESOURCE_EXHAUSTED` even
when every visible selection is a custom model.

Because a subagent shares your main session's model id on agy 1.5.x, the proxy
identifies those turns by their subagent labels, **never** by the model id —
so your main chat is never moved. This routing is **opt-in**: it only runs when
an `agent-models.json` exists in the config directory. Saving a custom model
changes nothing — a setup that chats with native Gemini keeps its subagents and
background turns on Gemini.

To turn it on, create `~/.free-antigravity/agent-models.json`. A file with
just a `default` key routes every subagent/background turn to that model
(your main session is untouched):

```json
{
  "default": "GPT-4o (OpenAI)"
}
```

Specific keys override `default` per subagent type, agent, or tier:

```json
{
  "research": "GPT-4o (OpenAI)",
  "my-research-agent": "GPT-4o (OpenAI)",
  "flash": "Llama 3 (Local)",
  "pro": "Claude Opus 4.7",
  "gemini-4-hydrogen-tiered-high": "Claude Opus 4.7",
  "default": "GPT-4o (OpenAI)"
}
```

Keys may be a subagent type (the `subagent_type` label, e.g. `research`), an
agent name (matched against the agent's system instruction), a tier name, an
internal identifier, or `default`. Values name a configured custom model (by
`displayName`, `name`, slug, or external model name) — or `"google"` (alias
`"native"`) sends that key upstream to native Gemini unchanged instead of
intercepting it. To target a specific built-in Google model instead of keeping
the incoming model id, use `"google:<model_id>"` or `"native:<model_id>"`
(for example `"google:gemini-4-neon-medium"` or `"google:gemini-4-hydrogen-low"`),
which rewrites only the top-level `model` field before forwarding upstream.
Run `antigravity models` and use the first-column id of any non-`custom-*`
entry to list the built-in model ids available to your account.

When a subagent inherits a custom model, an explicit mapping takes priority.
Without a matching entry or default, it keeps the selected custom model.
Plain `"google"` and `"native"` also keep that custom model because Google
cannot accept its ID. Use `"google:<model_id>"` to switch to a Google model.

An entry value can also be an object with an optional `contextReserve` when a
custom backend has a smaller window than `agy`'s native tier budget:

```json
{
  "reviewer": { "model": "GPT-4o (OpenAI)", "contextReserve": 112000 },
  "default": "GPT-4o (OpenAI)"
}
```

`contextReserve` defaults to `0`. When set, the proxy adds it to the prompt and
total token counts reported back to `agy` (leaving output counts, model input,
and provider billing unchanged), so automatic compaction triggers with that
much headroom. For example, on a tier with a 512,000-token budget, `112000`
targets compaction around 400,000 actual input tokens. On OpenAI-compatible
streaming backends, `stream_options: { include_usage: true }` is sent only when
`contextReserve` is positive so entries without a reserve keep their existing
request shape.

Your main session and any model you select explicitly (e.g. `gemini-3-pro`) are
never intercepted — native Gemini keeps working alongside custom models.

### Importing from Desktop Antigravity

```bash
antigravity custom-models import
```

> **NOTE:** The desktop app encrypts its API keys for itself, so the CLI cannot read them. Those models are imported without a key, and the command lists them. Enter their keys again with `antigravity custom-models add`.


## Technical Details

### Binary Patching

On first run, the CLI patches `agy` so that its Cloud Code endpoint points at the local proxy:

```
https://daily-cloudcode-pa.googleapis.com  → http://localhost:50998/v1internal/xxxxxxx
```

* **One endpoint, same length**: The replacement is exactly as long as the original URL, so nothing else in the binary moves. Only this endpoint is redirected. If a build does not contain it, the production host (`https://cloudcode-pa.googleapis.com`) is redirected instead. Sign-in and all other Google URLs are never changed.
* **One backup**: The original binary is saved first, with the agy version and a timestamp in its name (e.g. `agy.exe.bak-1.2.3-2026-05-25T00-30-28-323Z`). `agy` is about 150 MB, so only the original of the installed build is kept: when agy updates itself and is patched again, the previous backup is removed.
* **Check and undo**: `agy --version` must answer before the patch and still answer after it. Each check may take up to 30 seconds, because the first start of a file that has just changed is slow. If the patched binary does not answer, the original is copied back and the problem is printed.
* **Restore**: `antigravity restore` puts the newest unpatched backup back.

`agy` then sends its Cloud Code requests (`fetchAvailableModels`, `streamGenerateContent`, etc.) through the local proxy, where custom model definitions are injected into both the `models` list and `agentModelSorts` (required for models to appear in the agy model selector).

> **While `agy` is patched, start it through `antigravity`.** Plain `agy` would send its requests to a proxy that is not running. Run `antigravity restore` to get the original back. When agy updates itself, the new binary is patched on the next start.

Patches written by earlier versions for port 50999 are moved to the current port.

**Port Isolation:** The CLI proxy uses port **50998** by default, separate from the desktop Antigravity proxy on port 50999. Both can run simultaneously without conflict. If port 50998 is busy, the proxy falls back to a dynamic port automatically.

#### macOS Code Signing and Quarantine
On macOS, patching the binary invalidates its code signature. The CLI automatically runs ad-hoc self-signing via `codesign` and clears macOS quarantine flags via `xattr` to ensure the patched binary runs without OS security alerts.

### Proxy Server

The proxy runs on `http://127.0.0.1:50998` (with automatic fallback if busy) and:

1. **Intercepts `fetchAvailableModels`**: Merges custom model definitions into both `models` and `agentModelSorts` in the response
2. **Intercepts `generateContent`/`streamGenerateContent`**: Routes custom model requests to external APIs with format translation
3. **URL normalization**: Strips binary patch padding from incoming requests before forwarding to Google
4. **Translates formats**: Gemini ↔ OpenAI / Anthropic / Ollama / Google AI Studio
5. **Transparent forwarding**: All other requests pass through to Google unchanged
6. **Graceful fallback**: If the Google API is unreachable, returns custom models directly with proper sort ordering

**Local only.** The proxy listens on `127.0.0.1`. It answers only requests addressed to its own `Host`, refuses requests that come from a web page (an `Origin` of another site), and sends no CORS headers. A site open in your browser cannot use it.

**Large requests.** The proxy forwards requests of up to 480 MiB and answers a larger one with a readable `413`, and while it reads a request it briefly needs up to about six times that request's size in free memory (allow for roughly 3 GiB when a request nears the limit).

### Provider Translation

| Provider | Request Translation | Response Translation | Streaming |
|---|---|---|---|
| **OpenAI** | Gemini → Chat Completions | Chat Completions → Gemini | SSE delta → Gemini chunks |
| **Anthropic** | Gemini → Messages API | Messages → Gemini | SSE events → Gemini chunks |
| **Ollama** | Gemini → OpenAI-compatible | OpenAI → Gemini | Same as OpenAI |
| **Google AI Studio** | Passthrough (native Gemini) | Passthrough | SSE chunks |
| **OpenRouter** | Same as OpenAI | Same as OpenAI | Same as OpenAI |
| **Custom** | Same as OpenAI | Same as OpenAI | Same as OpenAI |


## Update Resilience

`agy` updates itself often. This is how the CLI keeps working across those updates:

| Feature | Description |
|---|---|
| **Same-length patch** | The Cloud Code endpoint is found in each new binary and replaced by a local URL of the same length. No offsets or version tables are involved. |
| **One backup** | Each patch first saves the original, tagged with the agy version and a timestamp, and removes the backup of the previous build. |
| **Check and undo** | After patching, `agy --version` must still answer. If it does not, the original is copied back and the problem is printed. |
| **Restore command** | `antigravity restore` puts the newest unpatched backup back. |
| **Published manifest** | The last agy version reported to work is published in this repository (`patch-manifest.json`). The CLI reads it at most once a day, with a cached and a bundled copy as fallback. |
| **Version notice** | On startup, the CLI tells you when your `agy` is newer than the last version reported to work. |

### How It Works

```
agy binary updated by Google
         ↓
free-antigravity-cli starts
         ↓
├─ Finds the Cloud Code endpoint in the new binary
├─ Saves the original, then writes the same-length local URL
├─ Checks that agy still starts
├─ Fail? → Original copied back, problem printed
└─ Success → Custom models available in agy selector
```

> **Note:** If a future `agy` build no longer contains this endpoint as plain text, the CLI leaves the binary unchanged and says so; custom models will then not appear. In that case, please [open an issue](https://github.com/vahapogut/free-antigravity-cli/issues).


## Development

The project uses **TypeScript** with ESLint and Prettier for code quality.

```bash
# Install dependencies
npm install

# Build
npm run build

# Run tests
npm test

# Lint
npx eslint src/

# Format
npx prettier --write src/
```

### Code Quality

| Tool | Purpose |
|---|---|
| **TypeScript** | Strict type checking (`tsc --noEmit`) |
| **ESLint** | Static analysis, no `require()` enforcement |
| **Prettier** | Consistent code formatting |
| **Jest** | Unit + integration tests |

---

## Testing

A comprehensive unit and integration test suite is provided using Jest to verify translation mechanics and proxy interception.

```bash
# Run tests
npm test
```


## Troubleshooting

**"You are currently not signed in" / "No models available"**

The CLI does not have its own login flow. You must sign in via the desktop Antigravity app first:

1. Open **Antigravity Desktop** (installed separately)
2. Sign in with your Google account
3. Close and reopen the CLI: `antigravity`

**"Port 50998 is already in use"**

A previous CLI session may still be running. Kill stale processes:

```bash
# Windows
taskkill //F //IM agy.exe

# macOS/Linux
pkill agy
```

**"The proxy logged 3 problems while agy was running"**

`agy` draws on the whole terminal, so the proxy does not print there while `agy` runs. Its warnings and errors go to `proxy.log` in the config directory (`~/.free-antigravity/proxy.log`), and the wrapper names the file once `agy` has exited. For example, `getaddrinfo ENOTFOUND daily-cloudcode-pa.googleapis.com` in it means that Google could not be reached, usually because there was no internet connection.

At about 1 MB the file is renamed to `proxy.log.1`, which replaces the previous one. If you redirect stderr (`antigravity 2> errors.txt`), the messages go there instead of `proxy.log`.

**"Could not patch agy" / "The patched agy did not start"**

This can happen when Google updates `agy` and the patch doesn't apply cleanly, or when the file is in use. When the patched binary does not start, the CLI copies the original back by itself and prints what went wrong.

On Windows a program's file cannot be replaced while it runs, nor for a moment after it has exited. The CLI therefore tries again for about a second before it reports the file as in use. If the message stays, another `agy` is still running. That is not always a window: `agy` starts a background updater (`agy --bg-updater`) that can keep running after you close it. Wait for it to finish, or stop it with the commands above.

To go back to the original binary at any time:

```bash
antigravity restore
```

To restore by hand instead:

```bash
# Find the backup
ls ~/.local/share/agy/bin/agy.bak-*

# Restore (macOS/Linux)
cp ~/.local/share/agy/bin/agy.bak-<version>-<timestamp> ~/.local/share/agy/bin/agy

# Restore (Windows — PowerShell)
Copy-Item "$env:LOCALAPPDATA\agy\bin\agy.exe.bak-*" "$env:LOCALAPPDATA\agy\bin\agy.exe"
```

If the issue persists after a rollback, try updating `free-antigravity-cli`:

```bash
npm install -g free-antigravity-cli@latest
```

**Custom models not appearing in agy**

1. Verify models are added: `antigravity custom-models list`
2. Ensure API keys are valid (desktop-imported keys may need re-entry)
3. Restart the CLI after adding models


## FAQ

**Q: Is a Google account required?**

Yes. The CLI does not have its own login flow. You must sign in to the desktop Antigravity app first with a Google account. The CLI reuses that authentication.

**Q: Are my API keys safe?**

API keys are stored in `~/.free-antigravity/models.json`, encrypted with AES-256-GCM under a random key kept in `~/.free-antigravity/.credentials-key`. Both files are readable only by your user account. Keys are sent only to the provider you configured (e.g. OpenAI, Anthropic), never to Google or anyone else.

This keeps your keys out of backups, synced folders and shared copies of `models.json`. It does not protect them from software running under your own account, which can read the key file too. See [How API Keys Are Protected](#how-api-keys-are-protected).

**Q: Will this break when Google updates `agy`?**

Usually not. The CLI looks for the Cloud Code endpoint in each new binary, so most updates are handled on the next start, and a patch that leaves `agy` unable to start is undone. See [Update Resilience](#update-resilience) for details.

**Q: Can I use this without installing the official Antigravity CLI?**

No. This tool wraps the official `agy` CLI, which must be installed separately. The CLI patches `agy` at runtime to inject custom models.

**Q: Why are my desktop-imported API keys not working?**

Desktop Antigravity encrypts API keys for itself, so the CLI cannot read them. The import lists the models this applies to; enter their keys again with `antigravity custom-models add`.

**Q: Can I run the proxy on a different port?**

The proxy uses port **50998** by default. If that port is busy, it automatically falls back to a dynamic port. You do not need to configure this manually.

**Q: Does this work on macOS with Gatekeeper?**

Yes. On macOS, the CLI automatically re-signs the patched binary with `codesign --force --sign -` and clears quarantine flags with `xattr`. If you still see a security warning, you may need to allow it in **System Settings → Privacy & Security**.

**Q: How do I completely uninstall?**

```bash
# Put the original agy binary back first
antigravity restore

# Uninstall the CLI
npm uninstall -g free-antigravity-cli

# Remove configuration
rm -rf ~/.free-antigravity
```


## Changelog

### v1.2.4 (2026-12-12)

Thanks to VickY0E for both changes (#19, #20).

- **fix**: Requests over 10 MiB no longer fail. The proxy dropped the connection for any request above 10 MiB, including Gemini turns it only passes through, so a long conversation with screenshots could stop working. The limit is now 480 MiB, and a larger request gets a readable `413` that says how big it was. See [Proxy Server](#proxy-server).
- **feature**: An `agent-models.json` entry can be an object with a `contextReserve`, for example `{"reviewer": {"model": "GPT-4o (OpenAI)", "contextReserve": 112000}}`. For that entry the proxy adds the reserve to the prompt and total token counts it reports to agy, so agy's automatic compaction starts earlier when the custom model has a smaller context window than agy expects. Without it nothing changes. See [Subagent and Background Requests](#subagent-and-background-requests-agent-modelsjson).

### v1.2.3 (2026-12-10)

Thanks to mwpastore for the change (#16) and KAIRI3901 for the report (#14).

- **feature**: Subagent and background turns can go to a custom model. agy sends them without a model you picked, so they went to Google even when you chatted with a custom model, used your Gemini quota and could fail with `429 RESOURCE_EXHAUSTED` (#14). This is opt-in: create `agent-models.json` in the config directory, for example `{"default": "GPT-4o (OpenAI)"}`. Keys can also name a subagent type such as `research`, an agent name, a tier (`flash`, `pro`, `flash_lite`) or an internal model id, and the value `"google"` keeps a key on Gemini. Your main session is never moved: on agy 1.5.x it shares its model id with its subagents, so subagent turns are recognised by their request labels instead. Without the file nothing changes. See [Subagent and Background Requests](#subagent-and-background-requests-agent-modelsjson).

### v1.2.2 (2026-12-09)

Thanks to mwpastore for the fix (#15) and KAIRI3901 for the report (#14).

- **fix**: Tool calls from OpenAI-compatible providers (`openai`, `custom`, `ollama`, `openrouter`, `groq`, ...) reach agy unchanged. Earlier versions added an `AbsolutePath` argument to `read_file`, `write_file`, `invoke_subagent` and other tools whose arguments contain a path-like string, and rewrote some `run_command` calls into tools agy 1.4 and later no longer has. agy 1.5 rejected those calls (`additional properties 'AbsolutePath' not allowed`) and the model kept retrying (#14). The `anthropic` provider already did this in 1.2.0.

### v1.2.1 (2026-11-22)

- **fix**: Tool schemas sent to OpenAI-compatible providers (`openai`, `custom`, `ollama`, `openrouter`, `groq`, ...) carry `minLength`, `maxItems` and similar keywords as numbers. agy sends them as strings, and servers that build a grammar from the schema, such as llama.cpp, rejected the request (#11). The `anthropic`, `llamacpp` and `lmstudio` providers already did this in 1.2.0.
- **fix**: An `AGY_BIN` that names a missing file is an error now. Earlier versions quietly used the `agy` on PATH or in the default location instead, and patched, restored or started that one. `antigravity configure` shows the problem too.

### v1.2.0 (2026-11-11)

Security and correctness release. Thanks to @luanweslley77 for the reports (#1 to #6) and to @iOSDevSK for the Anthropic fixes and prompt caching (#7, #8).

- **security**: The local proxy now serves only the local `agy`. It checks `Host`, refuses requests from web pages, and sends no CORS headers (#4).
- **security**: Saved API keys are encrypted with AES-256-GCM under a random key file instead of a key derived from the user name. `models.json` and the key file are readable only by their owner (#3).
  - Keys saved by earlier versions are re-encrypted automatically on the first start.
  - Until then they were only obscured. If someone else could read your `models.json`, rotate those keys at the provider.
- **security**: `--verbose` no longer prints the `Authorization` header or API keys.
- **fix**: `agy` is started without a shell, so multi-word arguments arrive intact and the Node `DEP0190` warning is gone (#6).
- **fix**: `antigravity models` reaches the official `agy models` command. The wrapper's model management is now `antigravity custom-models`; the old `models list|add|remove|import` spellings still work (#5).
- **fix**: Patch problems are always printed. A patched binary that no longer starts is replaced by the original. `antigravity restore` undoes the patch (#2).
  - One backup of the original is kept next to `agy`, not one per update.
  - On Windows a file that is briefly in use is tried again for about a second instead of failing at once.
- **fix**: Only the Cloud Code endpoint is ever rewritten. The generic rewrite of other `googleapis.com` URLs is removed; it never ran in practice and would have damaged them.
- **fix**: The published patch manifest is actually loaded (the URL named a branch that does not exist), is cached for a day, and the version notice appears only for `agy` versions newer than the last one reported to work (#1).
- **fix (Anthropic)**: Valid `anthropic-version` header, numeric schema keywords, streamed tool arguments, one tool-call context per stream, and tool-call arguments passed through unchanged, so Anthropic models work with agy 1.4.x (#7).
- **feat (Anthropic)**: Prompt caching for requests to the Anthropic API (#8).
- **fix (Anthropic)**: `temperature` is no longer sent to current Claude models, which reject it.
- **fix**: The wrapper's own status lines go to stderr. Stdout carries only what `agy` prints, so `--output-format json` and `antigravity acp` can be read by other programs.
- **change**: `FREE_ANTIGRAVITY_HOME` overrides the configuration directory.
- Checked against `agy` 1.5.6 and 1.0.3 on Windows.

### v1.1.0 (2025-05-25)

- **feat**: Update-resilient binary patching system
  - Flexible `patchUrlFlexible()` with null-byte padding for variable-length URLs
  - Runtime `discoverGoogleUrls()` to find and patch new Google endpoints automatically
  - Versioned backups (`agy.exe.bak-<version>-<timestamp>`) for traceable rollback
  - Automatic rollback on patch failure via `rollback.ts`
- **feat**: Remote patch manifest loader (`manifest.ts`) with offline cache fallback
- **feat**: Agy version compatibility check on startup
- **test**: 9 new compatibility tests (`tests/compat.test.ts`)
- **docs**: Updated README with Update Resilience section, troubleshooting, and demo screenshot

### v1.0.20

- Initial stable release with support for 15+ providers
- Binary patching, proxy interception, and format translation
- Model management (add, remove, list, import from desktop)
- Streaming and non-streaming custom model requests


## Security

### Reporting Vulnerabilities

If you discover a security issue, please **do not open a public issue**. Instead, contact the maintainer directly at **vahap.ogut@outlook.com** or via [LinkedIn](https://www.linkedin.com/in/abdulvahap-ogut-343992398/).

### How API Keys Are Protected

| Layer | Protection |
|---|---|
| **Storage** | `~/.free-antigravity/models.json`, written with owner-only permissions (`0600`; on Windows the file inherits the permissions of your profile folder) |
| **Encryption** | AES-256-GCM under a random 256-bit key in `~/.free-antigravity/.credentials-key` (owner-only) |
| **Transport** | Sent only to the provider you configured (OpenAI, Anthropic, etc.) via HTTPS |
| **Memory** | Decrypted only when needed; not logged or persisted in plain text |

**What this does and does not protect.** The key file sits next to the data it protects. Encryption therefore keeps your keys out of backups, synced folders and copies of `models.json` that you share, but not from software running under your own user account. Back up `.credentials-key` together with `models.json`, or enter the keys again after restoring.

**Upgrading from 1.1.5 or earlier.** Those versions derived the encryption key from your user name, which is not a secret. Your saved keys are re-encrypted automatically the first time 1.2.0 starts. If anyone else could read your `models.json` before that, rotate those keys at the provider.

### Local Proxy Access

The proxy listens on `127.0.0.1` only. It accepts a request only when its `Host` header is the proxy's own address, refuses requests whose `Origin` is another site, and sends no CORS headers, so a web page open in your browser cannot use it. Other programs running on your computer can still reach it, as with any local service.

### macOS Code Signing

Patching the `agy` binary invalidates its original code signature. The CLI automatically:
1. Backs up the original binary
2. Applies the patch
3. Re-signs with `codesign --force --sign -`
4. Clears quarantine with `xattr -d com.apple.quarantine`

If you prefer not to patch, you can manually configure a system-wide proxy instead (advanced).

| Feature | Free Antigravity CLI | Google agy CLI |
|---|---|---|
| **Open Source** | Yes (Apache 2.0) | No |
| **Custom Models** | Yes | No |
| **OpenAI / Anthropic / Ollama** | Yes | No |
| **Gemini** | Yes | Yes |
| **All agy Features** | Yes (wraps agy) | Yes |
| **Size** | ~90 KB | 151 MB |
| **npm Install** | Yes | No |
| **Auto-updates** | Via npm | Built-in |
| **Update Resilience** | Yes (v1.1.0+) | N/A |


## Contributing

Pull requests welcome at [github.com/vahapogut/free-antigravity-cli](https://github.com/vahapogut/free-antigravity-cli).


## Acknowledgments

- Thanks to the **Antigravity** team for building the `agy` CLI that this project wraps.
- Thanks to all **contributors** who reported issues, tested patches, and submitted PRs.
- Special thanks to the **open-source AI community** for making multi-provider access possible.


## License

Apache License 2.0 - see [LICENSE](LICENSE).


## Author

**Developed By [Abdulvahap Ogut](https://www.linkedin.com/in/abdulvahap-ogut-343992398/)**
