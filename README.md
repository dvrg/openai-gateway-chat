# AI Gateway Chat (OpenAI-Compatible)

Private VS Code / Antigravity IDE extension that brings AI chat and workspace-aware Agent Mode to any OpenAI-compatible API gateway (such as CPAMP / CLIProxyAPI, Ollama, LM Studio, LiteLLM, vLLM, or OpenRouter) with full API customization and no public marketplace requirement.

## Problem We Solve

Built-in IDE AI assistants—such as **VS Code Copilot** and **Antigravity IDE's native agent**—currently do not let you modify or override their underlying API gateway. If you want to route requests through your own infrastructure, local models, or custom endpoints, you are locked into the vendor-hosted backend.

Developers commonly need to:
- **Route through local or team AI gateways** (such as CPAMP / CLIProxyAPI, LiteLLM, or internal corporate proxies) for unified routing, observability, or quota management.
- **Run local or self-hosted models** (Ollama, LM Studio, vLLM) for privacy, offline development, or cost control.
- **Switch freely across providers and arbitrary model IDs** (OpenRouter, custom OpenAI-compatible servers) and pass custom HTTP headers or sampling parameters.

**AI Gateway Chat** solves this by recreating both **Chat** and workspace-aware **Agent** capabilities directly inside the IDE sidebar, while extending them with full API gateway customization—custom base URLs (with automatic `/v1` resolution), custom headers, arbitrary model IDs, configurable agent limits, and secure local key storage.

## Features

- **Custom OpenAI-Compatible API Gateway**: Configure any `aiGatewayChat.baseUrl` (automatically tries both `<baseUrl>/v1/...` and `<baseUrl>/...` unless `/v1` is already present, and caches the working route). Attach custom HTTP headers via `aiGatewayChat.extraHeaders`, customize `systemPrompt`, `temperature`, and `maxTokens`, and store API keys securely in VS Code `SecretStorage` (`context.secrets`)—never hardcoded or sent back to the webview.
- **Three Interaction Modes (`Ask`, `Agent · Review`, `Agent · Auto-edit`)**: Switch modes directly from the composer:
  - **Ask**: Chat-only mode for answering questions without reading or modifying workspace files.
  - **Agent · Review** *(default)*: Uses OpenAI `tools` / `tool_calls` to inspect your workspace and presents inline approval cards with **Preview Diff**, **Approve**, and **Reject** before writing, editing, deleting files, or running commands.
  - **Agent · Auto-edit**: Automatically applies `write_file` and `edit_file` changes for faster iteration while still requiring explicit approval for `delete_file` and `run_command`.
- **Workspace Agent Tools**: Built-in tools for `list_files`, `read_file`, `search_files`, `get_diagnostics`, `write_file`, `edit_file`, `delete_file`, and optional `run_command` (toggleable via `aiGatewayChat.enableRunCommand`).
- **Searchable Model Picker & Custom Model IDs**: Fetches available models from `/models` with one-click refresh, filters models as you type, and allows entering any custom model ID directly.
- **Streaming & Reasoning Support**: Streams SSE responses in real time with a **Stop** button to cancel mid-generation, and renders reasoning/thinking output for models that emit `reasoning_content` or `reasoning` deltas.
- **Editor Context, Code Actions & Code Block Fallbacks**:
  - Click **File** or **Selection** in the composer toolbar to attach the active editor file or selected lines.
  - Right-click selected code → **AI Gateway** → **Explain Selected Code**, **Refactor Selected Code**, or **Fix Selected Code** (automatically includes inline editor diagnostics for Fix).
  - Every fenced code block includes **Copy**, **Insert**, and **Save File** buttons so you can save generated files even with models or routes that do not support tool calling.
- **Project & Global Skills (`/` Picker & `Skills` Button)**: Automatically discovers `SKILL.md` skills (with YAML frontmatter) from project folders (`.agents/skills`, `.agent/skills`, `.gemini/skills`, `.claude/skills`, `.agents/plugins/*/skills`) and global folders (`~/.gemini/config/skills`, `~/.agents/skills`, `~/.gemini/antigravity/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/config/plugins/*/skills`, plus `aiGatewayChat.extraSkillPaths`). Type `/` in the prompt or click **Skills** to attach skills, or run `AI Gateway: Reload Skills`.
- **Long-Running Agent Workflows**: Configure `aiGatewayChat.maxAgentSteps` (default `25`, up to `500`, or `0` for unlimited) and `aiGatewayChat.commandTimeoutSeconds` (default `120`s, or `0` for no timeout) right in the Settings panel. When a step limit is reached, click **Continue** to resume seamlessly.
- **Persistent Chat History**: Conversations are saved locally in VS Code's extension global storage (`chat-history.json`) across IDE reloads. Click the clock button in the top bar (or run `AI Gateway: Show Chat History`) to filter by title, model, or workspace, resume, delete, or clear all sessions.

## Supported Gateways

- **CPAMP / CLIProxyAPI**: e.g. `http://localhost:8317/v1` or `http://localhost:<port>/<prefix>`
- **Ollama**: `http://localhost:11434/v1`
- **LM Studio**: `http://localhost:1234/v1`
- **vLLM**: `http://localhost:8000/v1`
- **LiteLLM**: `http://localhost:4000/v1`
- **OpenRouter / OpenAI-compatible Cloud**: `https://openrouter.ai/api/v1`
- **Custom / Corporate Proxies**: Any endpoint exposing OpenAI-compatible `/models` and `/chat/completions` routes (with or without `/v1`)

## How to Use

1. **Install the Extension**
   Download the latest `.vsix` from GitHub Releases or build and install locally (`make install` for Antigravity IDE, `make install-vscode` for VS Code—see [Build & Install Locally](#build--install-locally)).

2. **Open the Sidebar & Connect Your Gateway**
   - Click **AI Gateway** in the Activity Bar (or run `AI Gateway: Open Chat` from the Command Palette).
   - Click the **Gateway settings** (sliders) icon in the top-right header.
   - Enter your **Gateway Base URL**, optional **API Key** (stored in VS Code `SecretStorage`), optional **Default Model ID**, **Max Agent Steps**, and **Cmd Timeout sec**, then click **Save & Connect**.
   - For custom HTTP headers or extra skill directories, add them in VS Code `settings.json`:
     ```json
     {
       "aiGatewayChat.extraHeaders": {
         "HTTP-Referer": "https://example.local",
         "X-Title": "IDE Gateway Chat"
       },
       "aiGatewayChat.extraSkillPaths": [
         "~/my-shared-skills"
       ]
     }
     ```

3. **Select a Model & Mode**
   - Click **Select model** in the composer toolbar to pick from fetched `/models`, refresh the list, or type a custom model ID.
   - Choose **Ask**, **Agent · Review**, or **Agent · Auto-edit** from the mode menu depending on whether you want chat-only answers, diff-reviewed edits, or automatic file writes/edits.

4. **Attach Context, Skills, or Trigger Code Actions**
   - Click **File** or **Selection** in the composer to attach code from your active editor.
   - Type `/` in the prompt box or click **Skills** to search and attach `SKILL.md` skills.
   - Select code in any editor, right-click → **AI Gateway**, and choose **Explain Selected Code**, **Refactor Selected Code**, or **Fix Selected Code**.

5. **Review Approvals & Manage History**
   - In Agent Mode, inspect inline tool cards and click **Preview Diff**, **Approve**, or **Reject** (`delete_file` and `run_command` always require explicit approval).
   - Click **Stop** anytime to cancel a streaming response, or **Continue** when `maxAgentSteps` is reached.
   - Click **+** to start a new chat, or click the clock icon (`AI Gateway: Show Chat History`) to search and resume saved conversations.

## Configuration & Commands

### Settings

| Setting | Default | Description |
| --- | --- | --- |
| `aiGatewayChat.baseUrl` | `"http://localhost:11434/v1"` | Base URL for any OpenAI-compatible AI gateway (works with or without a trailing `/v1`). |
| `aiGatewayChat.defaultModel` | `""` | Default model ID to select when loading the chat sidebar. |
| `aiGatewayChat.systemPrompt` | `"You are a concise, accurate coding assistant inside an IDE. Use fenced code blocks with language tags for code."` | System prompt sent at the start of each chat conversation. |
| `aiGatewayChat.temperature` | `0.2` | Sampling temperature (`0` to `2`) sent to `/chat/completions`. |
| `aiGatewayChat.maxTokens` | `0` | Maximum tokens to generate (`0` omits the field and uses the server default). |
| `aiGatewayChat.extraHeaders` | `{}` | Optional extra HTTP headers sent with gateway requests. |
| `aiGatewayChat.maxAgentSteps` | `25` | Maximum autonomous tool-calling iterations per turn in Agent Mode (`0` = unlimited, max `500`). |
| `aiGatewayChat.commandTimeoutSeconds` | `120` | Timeout in seconds for `run_command` tool executions (`0` = no timeout, max `3600`). |
| `aiGatewayChat.enableRunCommand` | `true` | Allow Agent Mode to propose terminal commands (always requires explicit user approval). |
| `aiGatewayChat.extraSkillPaths` | `[]` | Additional directories to scan for Agent Skills (subfolders containing `SKILL.md`, supports `~`). |

### Commands

| Command | Description |
| --- | --- |
| `AI Gateway: Open Chat` | Focus and open the AI Gateway Chat sidebar. |
| `AI Gateway: Show Chat History` | Open the sidebar and display saved conversation history. |
| `AI Gateway: Explain Selected Code` | Send the current editor selection to the chat to explain it. |
| `AI Gateway: Refactor Selected Code` | Send the current editor selection to the chat for refactoring. |
| `AI Gateway: Fix Selected Code` | Send the current editor selection and matching diagnostics to fix issues. |
| `AI Gateway: Set API Key` | Prompt for and store the gateway API key in VS Code `SecretStorage`. |
| `AI Gateway: Clear API Key` | Remove the stored gateway API key from `SecretStorage`. |
| `AI Gateway: Reload Skills` | Re-scan project, global, and extra skill directories. |

## Build & Install Locally

```bash
make install          # Test, package .vsix, and install into Antigravity IDE
make install-vscode   # Test, package .vsix, and install into VS Code
```

Or run the underlying commands directly:

```bash
npm install
npm test
npm run package

# VS Code
code --install-extension ./openai-gateway-chat-0.8.0.vsix --force

# Antigravity IDE
"/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide" --install-extension ./openai-gateway-chat-0.8.0.vsix --force
```

## Automated Releases

GitHub Actions (`.github/workflows/release.yml`) automatically tests, packages, and publishes `.vsix` releases to **GitHub Releases**, **Open VSX Registry** (`open-vsx.org`), and **Visual Studio Marketplace** (`marketplace.visualstudio.com`):

- **Makefile release helper**:

```bash
make release VERSION=0.8.0         # Test, bump version, package, commit, tag, and push
make release-patch                 # Bump patch version, tag, and push (also release-minor / release-major)
make release-install VERSION=0.8.0 # Release and install into Antigravity IDE
```

- **Tag-triggered release**: Bump `package.json` and create a matching `v*` tag, or tag the current version:

```bash
# Bump version, commit, create v<version> tag, and push
npm version patch # or minor / major
git push origin main --follow-tags

# Or tag the existing package.json version
git tag v0.8.0
git push origin v0.8.0
```

- **Manual trigger**: Run the **Release VSIX** workflow from the GitHub Actions tab (`workflow_dispatch`), optionally specifying a `tag` (defaults to `v<package.json version>`), `prerelease` flag, `publish_openvsx` toggle (defaults to `true`), and `publish_marketplace` toggle (defaults to `true`).
- **Published assets**: Creates (or updates) the GitHub Release for that tag with `<name>-<version>.vsix`, `<name>-<version>.vsix.sha256`, install commands, and auto-generated release notes, then publishes the `.vsix` to Open VSX (auto-creating the `dvrg` namespace if needed) and Visual Studio Marketplace via Trusted Publishing (OIDC).

### Visual Studio Marketplace Setup (One-Time — Trusted Publishing)

Before the workflow can publish to [marketplace.visualstudio.com](https://marketplace.visualstudio.com), configure **Trusted Publishing (OIDC)** (no PAT or GitHub secret required):

1. **Create or open your publisher**: Sign in to the [Visual Studio Marketplace publisher management page](https://marketplace.visualstudio.com/manage) and create or select publisher ID `dvrg` (must match `publisher` in `package.json`).
2. **Create a Trusted Publishing policy**: Select **Trusted Publishing** → expand **Create** and enter:
   - **Policy name**: e.g., `Release workflow`
   - **Repository owner**: `dvrg`
   - **Repository**: `openai-gateway-chat`
   - **Workflow**: `release.yml`
   - **Environment**: *(leave empty)*
3. **Click Create**: For private repositories, run the workflow within 48 hours after creating the policy to activate it permanently.
4. **Pre-release versioning**: Visual Studio Marketplace requires numeric `MAJOR.MINOR.PATCH` versions (e.g., `0.8.1` with `prerelease: true`) and does not support hyphenated prerelease suffixes like `0.8.1-beta.1`.

### Open VSX Registry Setup (One-Time)

Before the workflow can publish to [open-vsx.org](https://open-vsx.org), complete these one-time steps from the [Open VSX Publishing Guide](https://github.com/eclipse-openvsx/openvsx/wiki/Publishing-Extensions):

1. **Create an Eclipse account**: Register at [accounts.eclipse.org/user/register](https://accounts.eclipse.org/user/register) with your **GitHub Username** matching the GitHub account you use on `open-vsx.org`.
2. **Sign the Publisher Agreement**: Log in to [open-vsx.org](https://open-vsx.org) with GitHub, open [Profile Settings](https://open-vsx.org/user-settings/profile), click **Log in with Eclipse**, and accept **Show Publisher Agreement**.
3. **Create an access token**: Generate a token under [open-vsx.org/user-settings/tokens](https://open-vsx.org/user-settings/tokens).
4. **Add the GitHub Actions secret**: In your GitHub repository go to **Settings → Secrets and variables → Actions → New repository secret**, name it `OVSX_PAT`, and paste the token.
5. **Namespace creation**: The workflow checks `https://open-vsx.org/api/dvrg` and automatically runs `npx ovsx create-namespace dvrg -p "$OVSX_PAT"` if the namespace does not yet exist. To mark published extensions as **verified**, follow [Claiming Namespace Ownership](https://github.com/eclipse-openvsx/openvsx/wiki/Namespace-Access).
