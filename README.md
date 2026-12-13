# AI Gateway Chat (OpenAI-Compatible)

Private VS Code / Antigravity IDE extension for chatting and running Agent Mode with any OpenAI-compatible AI gateway (such as CPAMP / CLIProxyAPI, Ollama, LM Studio, LiteLLM, vLLM, or OpenRouter) without publishing to a public marketplace.

## Features

- **Project & Global Skills (`/` Picker & `/ Skills`)**: Automatically discovers `SKILL.md` skills from project folders (`.agents/skills`, `.agent/skills`, `.gemini/skills`, `.claude/skills`, `.agents/plugins/*/skills`) and global folders (`~/.gemini/config/skills`, `~/.agents/skills`, `~/.gemini/antigravity/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/config/plugins/*/skills`, plus `aiGatewayChat.extraSkillPaths`). Type `/` in the prompt or click **`/ Skills`** to pick and attach skills to your message.
- **Persistent Chat History (🕒)**: Conversations are automatically saved locally in VS Code's extension global storage across IDE reloads. Click the **🕒** button in the top bar (or run `AI Gateway: Show Chat History`) to search, resume, or delete past conversations.
- **Agent Mode (OpenAI `tools` / `tool_calls`)**: Toggle between **Agent** and **Chat** in the composer. In Agent Mode, the model can inspect and modify your workspace using `list_files`, `read_file`, `search_files`, `get_diagnostics`, `write_file`, `edit_file`, `delete_file`, and optional `run_command`.
- **Long-Running Workflows**: Configure `aiGatewayChat.maxAgentSteps` (default `25`, up to `500`, or `0` for unlimited) and `aiGatewayChat.commandTimeoutSeconds` (default `120`s, or `0` for no timeout) right in the Settings panel. When a step limit is reached, click **Continue** to resume seamlessly.
- **Diff Preview & Approval Workflow**: Mutating edits (`write_file`, `edit_file`), deletions (`delete_file`), and terminal commands (`run_command`) render inline approval cards with **Preview Diff**, **Approve**, and **Reject**. You can optionally enable **Auto edits** for `write_file`/`edit_file` (`delete_file` and `run_command` always require explicit approval).
- **Fallback Save File on Code Blocks**: Every fenced code block has **Copy**, **Insert**, and **Save File** buttons—so you can still create files even with models or routes that don't support OpenAI tool calling.
- **Secure Key Storage**: API keys are stored in VS Code `SecretStorage` (`context.secrets`) and never hardcoded or sent back to the webview.
- **Flexible Gateway URL Resolution**: Automatically tries both `<baseUrl>/v1/...` and `<baseUrl>/...` unless `/v1` is already present.

## Supported Gateways

- **CPAMP / CLIProxyAPI**: e.g. `http://localhost:8317/v1` or `http://localhost:<port>/<prefix>`
- **Ollama**: `http://localhost:11434/v1`
- **vLLM**: `http://localhost:8000/v1`
- **LiteLLM**: `http://localhost:4000/v1`
- **OpenRouter / OpenAI-compatible Cloud**: `https://openrouter.ai/api/v1`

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

GitHub Actions (`.github/workflows/release.yml`) automatically tests, packages, and publishes `.vsix` releases to GitHub Releases:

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
git tag v0.7.0
git push origin v0.7.0
```

- **Manual trigger**: Run the **Release VSIX** workflow from the GitHub Actions tab (`workflow_dispatch`), optionally specifying a `tag` (defaults to `v<package.json version>`) and `prerelease` flag.
- **Published assets**: Creates (or updates) the GitHub Release for that tag with `<name>-<version>.vsix`, `<name>-<version>.vsix.sha256`, install commands, and auto-generated release notes.
