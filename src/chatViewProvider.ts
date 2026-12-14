import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { fetchModels } from './gatewayClient.js';
import { runAgentSession } from './agentRunner.js';
import { deriveSessionTitle, SessionStore } from './sessionStore.js';
import { discoverSkills, loadSkillContent } from './skillLoader.js';
import type {
  AttachedContext,
  ChatMessage,
  EditorCodeAction,
  ExtensionToWebviewMessage,
  GatewaySettings,
  QueuedActionPrompt,
  SkillInfo,
  SkillSummary,
  SubagentMode,
  ToolCall,
  ToolExecutionStatus,
  ToolPreviewBlock,
  UiAttachmentMeta,
  UiChatMessage,
  UiSubagentState,
  UiSubagentToolCall,
  UiToolCall,
  WebviewToExtensionMessage
} from './types.js';
import {
  normalizeCommandTimeoutSeconds,
  normalizeMaxAgentSteps,
  normalizeMaxParallelSubagents,
  normalizeSubagentMaxSteps
} from './workspaceHelpers.js';
import {
  createFileFromCodeInteractive,
  DiffPreviewProvider,
  getAgentTools,
  prepareToolExecution
} from './workspaceTools.js';

const API_KEY_SECRET = 'aiGatewayChat.apiKey';
const MAX_ATTACHMENT_CHARS = 32_000;
const MAX_SUBAGENT_RESULT_CHARS = 24_000;
const MAX_SUBAGENT_UI_SUMMARY_CHARS = 12_000;
const MAX_SUBAGENT_UI_PROMPT_CHARS = 2_000;

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

interface PendingApproval {
  resolve: (approved: boolean) => void;
  previewDiff?: () => Promise<void>;
}

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'aiGatewayChat.sidebar';

  private view?: vscode.WebviewView;
  private isWebviewReady = false;
  private activeAbortController?: AbortController;
  private activeRequestId?: string;
  private modelsRequestSeq = 0;
  private modelsAbortController?: AbortController;
  private sessionEpoch = 0;
  private hasPersistedCurrentSession = false;
  private queuedPrompt?: QueuedActionPrompt;
  private pendingOpenHistory = false;

  private currentSessionId: string | null = null;
  private currentSessionTitle = '';
  private currentSessionModel = '';
  private currentSessionWorkspace?: string;
  private currentSessionCreatedAt = 0;
  private uiMessages: UiChatMessage[] = [];
  private conversationHistory: ChatMessage[] = [];
  private readonly transientFailedMessages = new WeakSet<UiChatMessage>();
  private readonly allocatedUiToolCallIds = new WeakMap<UiChatMessage, Set<string>>();
  private readonly discoveredSkills = new Map<string, SkillInfo>();
  private readonly skillsByLowerName = new Map<string, SkillInfo>();
  private refreshSkillsPromise?: Promise<void>;

  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private availableModelIds = new Set<string>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly diffProvider: DiffPreviewProvider,
    private readonly sessionStore: SessionStore
  ) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.isWebviewReady = false;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'media')
      ]
    };

    webviewView.webview.html = this.buildWebviewHtml(webviewView.webview);

    webviewView.onDidDispose(() => {
      this.abortActiveRequest();
      this.modelsAbortController?.abort();
      if (this.view === webviewView) {
        this.view = undefined;
        this.isWebviewReady = false;
      }
    });

    webviewView.webview.onDidReceiveMessage((message: WebviewToExtensionMessage) => {
      void this.handleWebviewMessage(message);
    });
  }

  public async openSidebar(): Promise<void> {
    await vscode.commands.executeCommand('aiGatewayChat.sidebar.focus');
  }

  public async openHistory(): Promise<void> {
    await this.openSidebar();
    if (this.isWebviewReady && this.view) {
      this.postMessage({ type: 'openHistoryPanel' });
    } else {
      this.pendingOpenHistory = true;
    }
  }

  public async refreshSkills(): Promise<void> {
    if (this.refreshSkillsPromise) {
      return this.refreshSkillsPromise;
    }

    const run = (async () => {
      const config = vscode.workspace.getConfiguration('aiGatewayChat');
      const rawExtra = config.get<unknown>('extraSkillPaths');
      const extraPaths = Array.isArray(rawExtra)
        ? rawExtra.filter((item): item is string => typeof item === 'string')
        : [];
      const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map(
        (f) => f.uri.fsPath
      );

      const skills = await discoverSkills({
        workspaceRoots,
        homeDir: os.homedir(),
        extraPaths
      });

      this.discoveredSkills.clear();
      this.skillsByLowerName.clear();
      for (const skill of skills) {
        this.discoveredSkills.set(skill.id, skill);
        const lower = skill.name.toLowerCase();
        if (!this.skillsByLowerName.has(lower)) {
          this.skillsByLowerName.set(lower, skill);
        }
      }

      const summaries: SkillSummary[] = skills.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        scope: s.scope,
        source: s.source
      }));

      this.postMessage({ type: 'skillsLoaded', skills: summaries });
    })();

    this.refreshSkillsPromise = run;
    try {
      await run;
    } finally {
      if (this.refreshSkillsPromise === run) {
        this.refreshSkillsPromise = undefined;
      }
    }
  }

  public async promptForApiKey(): Promise<void> {
    const key = await vscode.window.showInputBox({
      title: 'AI Gateway: Set API Key',
      prompt:
        'Enter your OpenAI-compatible gateway API key (stored securely in SecretStorage). Leave blank to cancel.',
      password: true,
      ignoreFocusOut: true
    });

    if (key === undefined) {
      return;
    }

    const trimmed = key.trim();
    if (!trimmed) {
      vscode.window.showInformationMessage('AI Gateway: API key was not changed.');
      return;
    }

    await this.context.secrets.store(API_KEY_SECRET, trimmed);
    vscode.window.showInformationMessage('AI Gateway: API key saved to SecretStorage.');
    await this.sendSettingsSnapshot('settingsSaved');
    await this.refreshModels();
  }

  public async clearApiKey(): Promise<void> {
    await this.context.secrets.delete(API_KEY_SECRET);
    vscode.window.showInformationMessage('AI Gateway: API key cleared.');
    await this.sendSettingsSnapshot('settingsSaved');
    await this.refreshModels();
  }

  public async runPromptWithSelection(action: EditorCodeAction): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) {
      vscode.window.showWarningMessage(
        'AI Gateway: Select a block of code in the editor first.'
      );
      return;
    }

    const attachment = this.buildAttachmentFromEditor(editor, true);
    if (!attachment) {
      return;
    }

    let prompt: string;
    if (action === 'explain') {
      prompt = `Explain what the selected code in ${attachment.label} does, including any edge cases or subtle behavior.`;
    } else if (action === 'refactor') {
      prompt = `Refactor the selected code in ${attachment.label} for clarity, correctness, and maintainability. Return the improved code in a fenced code block.`;
    } else {
      const diagnosticsText = this.collectDiagnosticsForSelection(
        editor.document,
        editor.selection
      );
      prompt = diagnosticsText
        ? `Fix the issues in the selected code from ${attachment.label}.\n\nEditor diagnostics:\n${diagnosticsText}`
        : `Inspect the selected code in ${attachment.label} for bugs or potential issues and provide a fixed version.`;
    }

    await this.openSidebar();

    if (this.isWebviewReady && this.view) {
      this.postMessage({ type: 'triggerPrompt', prompt, attachment });
    } else {
      this.queuedPrompt = { prompt, attachment };
    }
  }

  private getSettings(): GatewaySettings {
    const config = vscode.workspace.getConfiguration('aiGatewayChat');
    const rawHeaders = config.get<unknown>('extraHeaders');
    const extraHeaders: Record<string, string> = {};

    if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
      for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
        if (typeof v === 'string') {
          extraHeaders[k] = v;
        }
      }
    }

    return {
      baseUrl: config.get<string>('baseUrl', 'http://localhost:11434/v1'),
      defaultModel: config.get<string>('defaultModel', ''),
      systemPrompt: config.get<string>(
        'systemPrompt',
        'You are a concise, accurate coding assistant inside an IDE. Use fenced code blocks with language tags for code.'
      ),
      temperature: config.get<number>('temperature', 0.2),
      maxTokens: config.get<number>('maxTokens', 0),
      extraHeaders,
      maxAgentSteps: normalizeMaxAgentSteps(
        config.get<number>('maxAgentSteps', 25)
      ),
      commandTimeoutSeconds: normalizeCommandTimeoutSeconds(
        config.get<number>('commandTimeoutSeconds', 120)
      ),
      enableRunCommand: config.get<boolean>('enableRunCommand', true),
      enableSubagents: config.get<boolean>('enableSubagents', true),
      maxParallelSubagents: normalizeMaxParallelSubagents(
        config.get<number>('maxParallelSubagents', 3)
      ),
      subagentMaxSteps: normalizeSubagentMaxSteps(
        config.get<number>('subagentMaxSteps', 12)
      )
    };
  }

  private async getApiKey(): Promise<string> {
    return (await this.context.secrets.get(API_KEY_SECRET)) ?? '';
  }

  private postMessage(message: ExtensionToWebviewMessage): void {
    void this.view?.webview.postMessage(message);
  }

  private async sendSettingsSnapshot(
    type: 'init' | 'settingsSaved'
  ): Promise<void> {
    const settings = this.getSettings();
    const apiKey = await this.getApiKey();
    this.postMessage({
      type,
      settings: {
        baseUrl: settings.baseUrl,
        defaultModel: settings.defaultModel,
        systemPrompt: settings.systemPrompt,
        temperature: settings.temperature,
        maxTokens: settings.maxTokens,
        maxAgentSteps: settings.maxAgentSteps,
        commandTimeoutSeconds: settings.commandTimeoutSeconds,
        enableRunCommand: settings.enableRunCommand,
        enableSubagents: settings.enableSubagents,
        maxParallelSubagents: settings.maxParallelSubagents,
        subagentMaxSteps: settings.subagentMaxSteps
      },
      hasApiKey: apiKey.trim().length > 0
    });
  }

  private async publishHistorySummaries(): Promise<void> {
    const sessions = await this.sessionStore.listSummaries();
    this.postMessage({
      type: 'historyUpdated',
      sessions,
      activeSessionId: this.currentSessionId
    });
  }

  private cloneSubagentState(
    sub: UiSubagentState,
    finalize: boolean
  ): UiSubagentState {
    return {
      ...sub,
      toolCalls: sub.toolCalls.map((tc) => {
        const nextStatus =
          finalize &&
          (tc.status === 'running' || tc.status === 'awaiting_approval')
            ? 'error'
            : tc.status;
        const keepApproval = !finalize && nextStatus === 'awaiting_approval';
        return {
          ...tc,
          preview: finalize
            ? undefined
            : tc.preview
              ? tc.preview.map((p) => ({ ...p }))
              : undefined,
          status: nextStatus,
          approvalId: keepApproval ? tc.approvalId : undefined,
          canPreviewDiff: keepApproval ? tc.canPreviewDiff : undefined
        };
      })
    };
  }

  private cloneUiMessages(
    finalize: boolean,
    includeTransient = true,
    sourceMessages: UiChatMessage[] = this.uiMessages
  ): UiChatMessage[] {
    return sourceMessages
      .filter((msg) => includeTransient || !this.transientFailedMessages.has(msg))
      .map((msg) => ({
        role: msg.role,
        model: msg.model,
        displayText: msg.displayText,
        reasoning: msg.reasoning,
        error: msg.error,
        attachments: msg.attachments ? [...msg.attachments] : undefined,
        skills: msg.skills ? [...msg.skills] : undefined,
        toolCalls: msg.toolCalls
          ? msg.toolCalls.map((tc) => ({
              ...tc,
              status:
                finalize &&
                (tc.status === 'running' || tc.status === 'awaiting_approval')
                  ? 'error'
                  : tc.status,
              subagent: tc.subagent
                ? this.cloneSubagentState(tc.subagent, finalize)
                : undefined
            }))
          : undefined
      }));
  }

  private async persistCurrentSession(finalize = false): Promise<void> {
    if (!this.currentSessionId) {
      return;
    }

    const epoch = this.sessionEpoch;
    const sessionId = this.currentSessionId;
    const uiMessages = this.cloneUiMessages(finalize, false);

    if (uiMessages.length === 0) {
      if (this.hasPersistedCurrentSession) {
        const sessions = await this.sessionStore.deleteSession(sessionId);
        if (this.sessionEpoch !== epoch || this.currentSessionId !== sessionId) {
          return;
        }
        this.hasPersistedCurrentSession = false;
        this.postMessage({
          type: 'historyUpdated',
          sessions,
          activeSessionId: this.currentSessionId
        });
      }
      return;
    }

    const sessions = await this.sessionStore.upsertSession({
      id: sessionId,
      title: this.currentSessionTitle || 'Untitled chat',
      model: this.currentSessionModel,
      workspaceName: this.currentSessionWorkspace,
      createdAt: this.currentSessionCreatedAt || Date.now(),
      updatedAt: Date.now(),
      uiMessages,
      apiMessages: [...this.conversationHistory]
    });

    if (this.sessionEpoch !== epoch) {
      return;
    }
    this.hasPersistedCurrentSession = true;
    this.postMessage({
      type: 'historyUpdated',
      sessions,
      activeSessionId: this.currentSessionId
    });
  }

  private resetActiveSession(): void {
    this.activeAbortController = undefined;
    this.activeRequestId = undefined;
    this.hasPersistedCurrentSession = false;
    this.currentSessionId = null;
    this.currentSessionTitle = '';
    this.currentSessionModel = '';
    this.currentSessionWorkspace = undefined;
    this.currentSessionCreatedAt = 0;
    this.uiMessages = [];
    this.conversationHistory = [];
  }

  private async handleWebviewMessage(
    message: WebviewToExtensionMessage
  ): Promise<void> {
    switch (message.type) {
      case 'ready': {
        this.isWebviewReady = true;
        await this.sendSettingsSnapshot('init');
        await this.publishHistorySummaries();
        await this.refreshSkills();
        if (this.currentSessionId && this.uiMessages.length > 0) {
          this.postMessage({
            type: 'sessionLoaded',
            session: {
              id: this.currentSessionId,
              title: this.currentSessionTitle,
              model: this.currentSessionModel,
              uiMessages: this.cloneUiMessages(false)
            }
          });
        }
        await this.refreshModels();
        if (this.pendingOpenHistory) {
          this.pendingOpenHistory = false;
          this.postMessage({ type: 'openHistoryPanel' });
        }
        if (this.queuedPrompt) {
          const queued = this.queuedPrompt;
          this.queuedPrompt = undefined;
          this.postMessage({
            type: 'triggerPrompt',
            prompt: queued.prompt,
            attachment: queued.attachment
          });
        }
        break;
      }

      case 'saveSettings': {
        const config = vscode.workspace.getConfiguration('aiGatewayChat');
        await config.update(
          'baseUrl',
          message.baseUrl.trim(),
          vscode.ConfigurationTarget.Global
        );
        await config.update(
          'defaultModel',
          message.defaultModel.trim(),
          vscode.ConfigurationTarget.Global
        );
        if (
          typeof message.maxAgentSteps === 'number' &&
          Number.isFinite(message.maxAgentSteps)
        ) {
          await config.update(
            'maxAgentSteps',
            normalizeMaxAgentSteps(message.maxAgentSteps),
            vscode.ConfigurationTarget.Global
          );
        }
        if (
          typeof message.commandTimeoutSeconds === 'number' &&
          Number.isFinite(message.commandTimeoutSeconds)
        ) {
          await config.update(
            'commandTimeoutSeconds',
            normalizeCommandTimeoutSeconds(message.commandTimeoutSeconds),
            vscode.ConfigurationTarget.Global
          );
        }
        if (
          typeof message.maxParallelSubagents === 'number' &&
          Number.isFinite(message.maxParallelSubagents)
        ) {
          await config.update(
            'maxParallelSubagents',
            normalizeMaxParallelSubagents(message.maxParallelSubagents),
            vscode.ConfigurationTarget.Global
          );
        }
        if (
          typeof message.subagentMaxSteps === 'number' &&
          Number.isFinite(message.subagentMaxSteps)
        ) {
          await config.update(
            'subagentMaxSteps',
            normalizeSubagentMaxSteps(message.subagentMaxSteps),
            vscode.ConfigurationTarget.Global
          );
        }

        if (message.clearApiKey) {
          await this.context.secrets.delete(API_KEY_SECRET);
        } else if (typeof message.apiKey === 'string' && message.apiKey.trim()) {
          await this.context.secrets.store(API_KEY_SECRET, message.apiKey.trim());
        }

        await this.sendSettingsSnapshot('settingsSaved');
        await this.refreshModels(message.baseUrl);
        break;
      }

      case 'refreshModels': {
        await this.refreshModels(message.baseUrl);
        break;
      }

      case 'newChat': {
        this.sessionEpoch += 1;
        this.abortActiveRequest();
        this.resetActiveSession();
        await this.publishHistorySummaries();
        break;
      }

      case 'listHistory': {
        await this.publishHistorySummaries();
        break;
      }

      case 'refreshSkills': {
        await this.refreshSkills();
        break;
      }

      case 'loadSession': {
        this.sessionEpoch += 1;
        const loadEpoch = this.sessionEpoch;
        this.abortActiveRequest();
        this.activeAbortController = undefined;
        this.activeRequestId = undefined;
        const loaded = await this.sessionStore.getSession(message.sessionId);
        if (this.sessionEpoch !== loadEpoch) {
          return;
        }
        if (!loaded) {
          this.postMessage({
            type: 'statusNotice',
            level: 'error',
            text: 'Saved chat session could not be found.'
          });
          await this.publishHistorySummaries();
          return;
        }
        this.currentSessionId = loaded.id;
        this.currentSessionTitle = loaded.title;
        this.currentSessionModel = loaded.model;
        this.currentSessionWorkspace = loaded.workspaceName;
        this.currentSessionCreatedAt = loaded.createdAt;
        this.hasPersistedCurrentSession = true;
        this.uiMessages = this.cloneUiMessages(true, true, loaded.uiMessages);
        this.conversationHistory = [...loaded.apiMessages];

        this.postMessage({
          type: 'sessionLoaded',
          session: {
            id: loaded.id,
            title: loaded.title,
            model: loaded.model,
            uiMessages: this.cloneUiMessages(false)
          }
        });
        await this.publishHistorySummaries();
        break;
      }

      case 'deleteSession': {
        const wasActive = message.sessionId === this.currentSessionId;
        if (wasActive) {
          this.sessionEpoch += 1;
          this.abortActiveRequest();
          this.resetActiveSession();
          this.postMessage({ type: 'sessionCleared' });
        }
        const sessions = await this.sessionStore.deleteSession(message.sessionId);
        this.postMessage({
          type: 'historyUpdated',
          sessions,
          activeSessionId: this.currentSessionId
        });
        break;
      }

      case 'clearHistory': {
        const confirm = await vscode.window.showWarningMessage(
          'Clear all saved AI Gateway chat history?',
          { modal: true },
          'Clear All'
        );
        if (confirm !== 'Clear All') {
          return;
        }
        this.sessionEpoch += 1;
        this.abortActiveRequest();
        this.resetActiveSession();
        const sessions = await this.sessionStore.clearAll();
        this.postMessage({ type: 'sessionCleared' });
        this.postMessage({
          type: 'historyUpdated',
          sessions,
          activeSessionId: null
        });
        break;
      }

      case 'sendMessage': {
        await this.handleSendMessage(
          message.requestId,
          message.model,
          message.userContent,
          message.userDisplayText,
          message.attachmentMeta,
          message.skillIds,
          message.agentMode,
          message.autoApproveEdits
        );
        break;
      }

      case 'continueAgent': {
        await this.handleContinueAgent(
          message.requestId,
          message.model,
          message.agentMode,
          message.autoApproveEdits
        );
        break;
      }

      case 'stopGeneration': {
        if (!message.requestId || message.requestId === this.activeRequestId) {
          this.clearPendingApprovals();
          this.activeAbortController?.abort();
        }
        break;
      }

      case 'toolApprovalResponse': {
        const pending = this.pendingApprovals.get(message.approvalId);
        if (pending) {
          this.pendingApprovals.delete(message.approvalId);
          pending.resolve(Boolean(message.approved));
        }
        break;
      }

      case 'previewToolDiff': {
        const pending = this.pendingApprovals.get(message.approvalId);
        if (pending?.previewDiff) {
          try {
            await pending.previewDiff();
          } catch (error) {
            this.postMessage({
              type: 'statusNotice',
              level: 'error',
              text: error instanceof Error ? error.message : String(error)
            });
          }
        }
        break;
      }

      case 'createFileFromCode': {
        await createFileFromCodeInteractive(message.code, message.language);
        break;
      }

      case 'attachActiveFile': {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          this.postMessage({
            type: 'statusNotice',
            level: 'error',
            text: 'No active editor file to attach.'
          });
          return;
        }
        const attachment = this.buildAttachmentFromEditor(editor, false);
        if (attachment) {
          this.postMessage({ type: 'attachmentAdded', attachment });
        }
        break;
      }

      case 'attachSelection': {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.selection.isEmpty) {
          this.postMessage({
            type: 'statusNotice',
            level: 'error',
            text: 'Select code in the active editor first.'
          });
          return;
        }
        const attachment = this.buildAttachmentFromEditor(editor, true);
        if (attachment) {
          this.postMessage({ type: 'attachmentAdded', attachment });
        }
        break;
      }

      case 'insertCode': {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          vscode.window.showWarningMessage(
            'AI Gateway: Open an editor to insert code.'
          );
          return;
        }
        await editor.edit((editBuilder) => {
          if (!editor.selection.isEmpty) {
            editBuilder.replace(editor.selection, message.code);
          } else {
            editBuilder.insert(editor.selection.active, message.code);
          }
        });
        break;
      }

      case 'openExternal': {
        try {
          const parsed = new URL(message.url);
          if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            await vscode.env.openExternal(vscode.Uri.parse(parsed.toString()));
          }
        } catch {
          // Ignore malformed URLs
        }
        break;
      }
    }
  }

  private async refreshModels(overrideBaseUrl?: string): Promise<void> {
    const requestSeq = ++this.modelsRequestSeq;
    this.modelsAbortController?.abort();
    const controller = new AbortController();
    this.modelsAbortController = controller;

    try {
      const settings = this.getSettings();
      const baseUrl = (overrideBaseUrl ?? settings.baseUrl).trim();
      const apiKey = await this.getApiKey();

      if (requestSeq !== this.modelsRequestSeq || controller.signal.aborted) {
        return;
      }

      if (!baseUrl) {
        this.availableModelIds.clear();
        this.postMessage({
          type: 'modelsError',
          error: 'Set a Gateway Base URL in Settings first.'
        });
        return;
      }

      const { models, resolvedUrl } = await fetchModels({
        baseUrl,
        apiKey,
        extraHeaders: settings.extraHeaders,
        signal: controller.signal
      });
      if (requestSeq !== this.modelsRequestSeq || controller.signal.aborted) {
        return;
      }
      this.availableModelIds = new Set(models.map((m) => m.id));
      this.postMessage({ type: 'modelsLoaded', models, resolvedUrl });
    } catch (error) {
      if (requestSeq !== this.modelsRequestSeq || controller.signal.aborted) {
        return;
      }
      this.availableModelIds.clear();
      this.postMessage({
        type: 'modelsError',
        error: error instanceof Error ? error.message : String(error)
      });
    } finally {
      if (this.modelsAbortController === controller) {
        this.modelsAbortController = undefined;
      }
    }
  }

  private clearPendingApprovals(): void {
    for (const [, pending] of this.pendingApprovals) {
      pending.resolve(false);
    }
    this.pendingApprovals.clear();
  }

  private abortActiveRequest(): void {
    this.clearPendingApprovals();
    const controller = this.activeAbortController;
    this.activeAbortController = undefined;
    this.activeRequestId = undefined;
    if (controller) {
      controller.abort();
    }
  }

  private isCurrentRun(controller: AbortController, runEpoch: number): boolean {
    return (
      this.activeAbortController === controller &&
      this.sessionEpoch === runEpoch
    );
  }

  private reconcileDanglingToolCalls(reason: string): void {
    let assistantIdx = -1;
    for (let i = this.conversationHistory.length - 1; i >= 0; i -= 1) {
      const msg = this.conversationHistory[i];
      if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
        assistantIdx = i;
        break;
      }
      if (msg.role !== 'tool') {
        break;
      }
    }
    if (assistantIdx === -1) {
      return;
    }

    const assistantMsg = this.conversationHistory[assistantIdx];
    const respondedIds = new Set<string>();
    for (let i = assistantIdx + 1; i < this.conversationHistory.length; i += 1) {
      const msg = this.conversationHistory[i];
      if (msg.role === 'tool' && msg.tool_call_id) {
        respondedIds.add(msg.tool_call_id);
      }
    }

    for (const tc of assistantMsg.tool_calls ?? []) {
      if (!respondedIds.has(tc.id)) {
        this.conversationHistory.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify({ ok: false, error: reason })
        });
      }
    }
  }

  private buildSystemPrompt(
    basePrompt: string,
    agentMode: boolean,
    enableSubagents: boolean
  ): string {
    const trimmed = basePrompt.trim();
    if (!agentMode) {
      return trimmed;
    }

    const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const workspaceNote = roots.length
      ? `Open workspace root(s): ${roots.join(', ')}.`
      : 'No workspace folder is currently open (mutating workspace tools will fail unless a folder is opened).';

    const lines = [
      `You are running in Agent Mode inside ${vscode.env.appName || 'the IDE'} with workspace tools.`,
      workspaceNote,
      'Always use workspace-relative paths when calling tools.',
      'Inspect existing files with list_files, read_file, or search_files before modifying them.',
      'Use write_file to create new files (or overwrite whole files) and edit_file for targeted replacements.',
      'After creating or editing files, summarize what changed concisely.'
    ];

    if (enableSubagents) {
      lines.push(
        'You also have run_subagent to delegate self-contained subtasks to isolated specialist agents in this session.',
        'For multi-area investigations, code reviews, or broad searches, emit multiple read-only run_subagent calls in the same turn so they run in parallel.',
        'Use mode="write" only when a subagent genuinely needs to edit files (write subagents run sequentially).',
        'Subagents do not see the parent chat history, so make each prompt self-contained; avoid spawning a subagent for a trivial single-file lookup.'
      );
    }

    const agentGuidance = lines.join('\n');
    return trimmed ? `${trimmed}\n\n${agentGuidance}` : agentGuidance;
  }

  private buildSubagentSystemPrompt(role: string, mode: SubagentMode): string {
    const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const workspaceNote = roots.length
      ? `Open workspace root(s): ${roots.join(', ')}.`
      : 'No workspace folder is currently open.';

    const modeInstruction =
      mode === 'write'
        ? 'You have workspace read and write tools. Inspect files before modifying them.'
        : 'You are in read-only mode (inspection tools only). Do not propose edits directly to the user; report exact findings back to the parent agent.';

    return [
      `You are a focused specialist subagent acting as "${role}" inside ${vscode.env.appName || 'the IDE'}.`,
      workspaceNote,
      modeInstruction,
      'Always use workspace-relative paths when calling tools.',
      'Work autonomously without asking the user follow-up questions.',
      'Return a concise, well-structured summary citing exact file paths and line numbers.'
    ].join('\n');
  }

  private waitForUserApproval(
    approvalId: string,
    previewDiff: (() => Promise<void>) | undefined,
    signal: AbortSignal
  ): Promise<boolean> {
    if (signal.aborted) {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      const onAbort = () => {
        this.pendingApprovals.delete(approvalId);
        resolve(false);
      };
      signal.addEventListener('abort', onAbort, { once: true });

      this.pendingApprovals.set(approvalId, {
        previewDiff,
        resolve: (approved: boolean) => {
          signal.removeEventListener('abort', onAbort);
          resolve(approved);
        }
      });
    });
  }

  private allocateUiToolCallId(
    assistantUiMsg: UiChatMessage,
    preferredId: string
  ): string {
    let used = this.allocatedUiToolCallIds.get(assistantUiMsg);
    if (!used) {
      used = new Set((assistantUiMsg.toolCalls ?? []).map((item) => item.toolCallId));
      this.allocatedUiToolCallIds.set(assistantUiMsg, used);
    }
    if (preferredId && !used.has(preferredId)) {
      used.add(preferredId);
      return preferredId;
    }
    const base = preferredId || 'tool';
    const uniqueId = `${base}::${crypto.randomUUID()}`;
    used.add(uniqueId);
    return uniqueId;
  }

  private upsertUiToolCall(
    assistantUiMsg: UiChatMessage,
    update: UiToolCall
  ): void {
    if (!assistantUiMsg.toolCalls) {
      assistantUiMsg.toolCalls = [];
    }
    const existing = assistantUiMsg.toolCalls.find(
      (item) => item.toolCallId === update.toolCallId
    );
    if (existing) {
      Object.assign(existing, update);
    } else {
      assistantUiMsg.toolCalls.push(update);
    }
  }

  private upsertSubagentToolCall(
    subagentState: UiSubagentState,
    update: UiSubagentToolCall
  ): void {
    const existing = subagentState.toolCalls.find(
      (item) => item.toolCallId === update.toolCallId
    );
    if (existing) {
      Object.assign(existing, update);
      if (update.status !== 'awaiting_approval') {
        delete existing.approvalId;
        delete existing.canPreviewDiff;
      }
    } else {
      subagentState.toolCalls.push(update);
    }
  }

  private emitToolUpdate(
    requestId: string,
    assistantUiMsg: UiChatMessage,
    payload: {
      toolCallId: string;
      name: string;
      summary: string;
      argsPreview: string;
      preview?: ToolPreviewBlock[];
      status: ToolExecutionStatus;
      approvalId?: string;
      canPreviewDiff?: boolean;
      resultPreview?: string;
      subagent?: UiSubagentState;
    },
    isActive?: () => boolean
  ): void {
    if (this.activeRequestId !== requestId || (isActive && !isActive())) {
      return;
    }
    this.upsertUiToolCall(assistantUiMsg, {
      toolCallId: payload.toolCallId,
      name: payload.name,
      summary: payload.summary,
      argsPreview: payload.argsPreview,
      preview: payload.preview,
      status: payload.status,
      resultPreview: payload.resultPreview,
      subagent: payload.subagent
    });
    this.postMessage({
      type: 'toolCallUpdate',
      requestId,
      ...payload
    });
  }

  private async executeWorkspaceToolCall(
    toolCall: ToolCall,
    uiToolCallId: string,
    settings: GatewaySettings,
    autoApproveEdits: boolean,
    signal: AbortSignal,
    allowedToolNames: ReadonlySet<string> | undefined,
    onUpdate: (
      payload: {
        toolCallId: string;
        name: string;
        summary: string;
        argsPreview: string;
        preview?: ToolPreviewBlock[];
        status: ToolExecutionStatus;
        approvalId?: string;
        canPreviewDiff?: boolean;
        resultPreview?: string;
      },
      isActive?: () => boolean
    ) => void,
    isActive?: () => boolean
  ): Promise<ChatMessage> {
    const toolName = toolCall.function.name;
    let parsedArgs: Record<string, unknown>;

    try {
      const raw = toolCall.function.arguments.trim();
      const parsed = raw ? (JSON.parse(raw) as unknown) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Tool arguments must be a JSON object.');
      }
      parsedArgs = parsed as Record<string, unknown>;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Invalid JSON arguments.';
      onUpdate({
        toolCallId: uiToolCallId,
        name: toolName,
        summary: `Invalid arguments for ${toolName}`,
        argsPreview: toolCall.function.arguments,
        status: 'error',
        resultPreview: message
      }, isActive);
      return {
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify({ ok: false, error: message })
      };
    }

    let prepared;
    try {
      prepared = await prepareToolExecution(
        toolName,
        parsedArgs,
        this.diffProvider,
        settings.enableRunCommand,
        settings.commandTimeoutSeconds,
        allowedToolNames
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onUpdate({
        toolCallId: uiToolCallId,
        name: toolName,
        summary: `${toolName} failed validation`,
        argsPreview: JSON.stringify(parsedArgs, null, 2),
        status: 'error',
        resultPreview: message
      }, isActive);
      return {
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify({ ok: false, error: message })
      };
    }

    if (signal.aborted) {
      throw new Error('Generation stopped.');
    }

    const needsApproval =
      prepared.approvalPolicy === 'always' ||
      (prepared.approvalPolicy === 'edit' && !autoApproveEdits);

    if (needsApproval) {
      const approvalId = crypto.randomUUID();
      onUpdate({
        toolCallId: uiToolCallId,
        name: prepared.name,
        summary: prepared.summary,
        argsPreview: prepared.argsPreview,
        preview: prepared.preview,
        status: 'awaiting_approval',
        approvalId,
        canPreviewDiff: prepared.canPreviewDiff
      }, isActive);

      const approved = await this.waitForUserApproval(
        approvalId,
        prepared.previewDiff,
        signal
      );

      if (!approved) {
        onUpdate({
          toolCallId: uiToolCallId,
          name: prepared.name,
          summary: prepared.summary,
          argsPreview: prepared.argsPreview,
          preview: prepared.preview,
          status: 'rejected',
          resultPreview: signal.aborted ? 'Aborted' : 'Rejected by user'
        }, isActive);
        if (signal.aborted) {
          throw new Error('Generation stopped.');
        }
        return {
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify({ ok: false, error: 'Rejected by user' })
        };
      }
    }

    onUpdate({
      toolCallId: uiToolCallId,
      name: prepared.name,
      summary: prepared.summary,
      argsPreview: prepared.argsPreview,
      preview: prepared.preview,
      status: 'running'
    }, isActive);

    try {
      const { output, resultPreview } = await prepared.run(signal);
      const status = output.ok === false ? 'error' : 'done';
      onUpdate({
        toolCallId: uiToolCallId,
        name: prepared.name,
        summary: prepared.summary,
        argsPreview: prepared.argsPreview,
        preview: prepared.preview,
        status,
        resultPreview
      }, isActive);
      return {
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify(output)
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onUpdate({
        toolCallId: uiToolCallId,
        name: prepared.name,
        summary: prepared.summary,
        argsPreview: prepared.argsPreview,
        preview: prepared.preview,
        status: 'error',
        resultPreview: signal.aborted ? 'Aborted' : message
      }, isActive);
      if (signal.aborted) {
        throw error;
      }
      return {
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify({ ok: false, error: message })
      };
    }
  }

  private async executeSingleToolCall(
    requestId: string,
    toolCall: ToolCall,
    assistantUiMsg: UiChatMessage,
    settings: GatewaySettings,
    autoApproveEdits: boolean,
    signal: AbortSignal,
    isActive?: () => boolean
  ): Promise<ChatMessage> {
    const uiToolCallId = this.allocateUiToolCallId(assistantUiMsg, toolCall.id);
    return this.executeWorkspaceToolCall(
      toolCall,
      uiToolCallId,
      settings,
      autoApproveEdits,
      signal,
      undefined,
      (payload, activeCheck) =>
        this.emitToolUpdate(requestId, assistantUiMsg, payload, activeCheck),
      isActive
    );
  }

  private async executeSubagentToolCall(
    requestId: string,
    toolCall: ToolCall,
    parentModel: string,
    assistantUiMsg: UiChatMessage,
    settings: GatewaySettings,
    autoApproveEdits: boolean,
    signal: AbortSignal,
    isActive?: () => boolean
  ): Promise<ChatMessage> {
    const uiToolCallId = this.allocateUiToolCallId(assistantUiMsg, toolCall.id);

    if (!settings.enableSubagents) {
      const message =
        'Subagents are disabled in settings (aiGatewayChat.enableSubagents).';
      this.emitToolUpdate(requestId, assistantUiMsg, {
        toolCallId: uiToolCallId,
        name: 'run_subagent',
        summary: 'Subagent disabled',
        argsPreview: toolCall.function.arguments,
        status: 'error',
        resultPreview: message
      }, isActive);
      return {
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify({ ok: false, error: message })
      };
    }

    let parsedArgs: Record<string, unknown>;
    try {
      const raw = toolCall.function.arguments.trim();
      const parsed = raw ? (JSON.parse(raw) as unknown) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Tool arguments must be a JSON object.');
      }
      parsedArgs = parsed as Record<string, unknown>;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Invalid JSON arguments.';
      this.emitToolUpdate(requestId, assistantUiMsg, {
        toolCallId: uiToolCallId,
        name: 'run_subagent',
        summary: 'Invalid arguments for run_subagent',
        argsPreview: toolCall.function.arguments,
        status: 'error',
        resultPreview: message
      });
      return {
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify({ ok: false, error: message })
      };
    }

    const rawRole = typeof parsedArgs.role === 'string' ? parsedArgs.role.trim() : '';
    const rawPrompt =
      typeof parsedArgs.prompt === 'string' ? parsedArgs.prompt.trim() : '';
    if (!rawRole || !rawPrompt) {
      const message = 'run_subagent requires non-empty "role" and "prompt" strings.';
      this.emitToolUpdate(requestId, assistantUiMsg, {
        toolCallId: uiToolCallId,
        name: 'run_subagent',
        summary: rawRole || 'run_subagent failed validation',
        argsPreview: JSON.stringify(parsedArgs, null, 2),
        status: 'error',
        resultPreview: message
      });
      return {
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify({ ok: false, error: message })
      };
    }

    const rawMode = parsedArgs.mode;
    if (
      rawMode !== undefined &&
      rawMode !== null &&
      rawMode !== 'read-only' &&
      rawMode !== 'write'
    ) {
      const message = 'run_subagent "mode" must be "read-only" or "write".';
      this.emitToolUpdate(requestId, assistantUiMsg, {
        toolCallId: uiToolCallId,
        name: 'run_subagent',
        summary: rawRole.slice(0, 80),
        argsPreview: JSON.stringify(parsedArgs, null, 2),
        status: 'error',
        resultPreview: message
      });
      return {
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify({ ok: false, error: message })
      };
    }

    const role = rawRole.slice(0, 80);
    const mode: SubagentMode = rawMode === 'write' ? 'write' : 'read-only';
    const requestedModel =
      typeof parsedArgs.model === 'string' ? parsedArgs.model.trim() : '';
    let subagentModel = requestedModel || parentModel;
    let modelWarning: string | undefined;
    if (
      requestedModel &&
      requestedModel !== parentModel &&
      this.availableModelIds.size > 0 &&
      !this.availableModelIds.has(requestedModel)
    ) {
      subagentModel = parentModel;
      modelWarning = `Requested model "${requestedModel}" is not listed by the gateway; fell back to "${parentModel}".`;
    }
    const rawSkill =
      typeof parsedArgs.skill === 'string' ? parsedArgs.skill.trim() : '';

    let resolvedSkill: SkillInfo | undefined;
    let skillWarning: string | undefined;
    let effectivePrompt = rawPrompt;
    if (rawSkill) {
      const normalizedSkillName = rawSkill.replace(/^\/+/, '').toLowerCase();
      if (this.discoveredSkills.size === 0) {
        await this.refreshSkills();
      }
      if (signal.aborted) {
        throw new Error('Generation stopped.');
      }
      resolvedSkill = this.skillsByLowerName.get(normalizedSkillName);
      if (resolvedSkill) {
        try {
          const instructions = await loadSkillContent(resolvedSkill.filePath);
          effectivePrompt = `Follow the instructions in the active skill below for this subtask.\n\n<active_skill name="${escapeXmlAttribute(resolvedSkill.name)}" scope="${escapeXmlAttribute(resolvedSkill.scope)}" path="${escapeXmlAttribute(resolvedSkill.filePath)}">\n${instructions}\n</active_skill>\n\n${rawPrompt}`;
        } catch {
          skillWarning = `Skill "${resolvedSkill.name}" could not be read.`;
          resolvedSkill = undefined;
        }
      } else {
        skillWarning = `Skill "${rawSkill}" was not found.`;
      }
    }

    if (signal.aborted || this.activeRequestId !== requestId || (isActive && !isActive())) {
      throw new Error('Generation stopped.');
    }

    const argsPreview = JSON.stringify(
      {
        role,
        mode,
        model: subagentModel,
        ...(resolvedSkill ? { skill: resolvedSkill.name } : {}),
        prompt:
          rawPrompt.length > 600
            ? `${rawPrompt.slice(0, 600)}\n... (${rawPrompt.length} chars)`
            : rawPrompt
      },
      null,
      2
    );

    const uiPrompt =
      rawPrompt.length > MAX_SUBAGENT_UI_PROMPT_CHARS
        ? `${rawPrompt.slice(0, MAX_SUBAGENT_UI_PROMPT_CHARS)}\n... (${rawPrompt.length} chars)`
        : rawPrompt;

    const subagentState: UiSubagentState = {
      role,
      mode,
      model: subagentModel,
      skill: resolvedSkill?.name,
      prompt: uiPrompt,
      currentStep: 0,
      maxSteps: settings.subagentMaxSteps,
      toolCalls: []
    };

    const emitSubagentState = (
      status: ToolExecutionStatus,
      resultPreview?: string,
      finalize = false
    ) => {
      if (this.activeRequestId !== requestId || (isActive && !isActive())) {
        return;
      }
      this.emitToolUpdate(requestId, assistantUiMsg, {
        toolCallId: uiToolCallId,
        name: 'run_subagent',
        summary: role,
        argsPreview,
        status,
        resultPreview,
        subagent: this.cloneSubagentState(subagentState, finalize)
      }, isActive);
    };

    emitSubagentState('running');

    const subagentTools = getAgentTools(
      mode === 'write' ? settings.enableRunCommand : false,
      {
        readOnly: mode === 'read-only',
        enableSubagents: false
      }
    );
    const allowedTools = new Set(subagentTools.map((t) => t.function.name));
    const subagentMessages: ChatMessage[] = [
      { role: 'user', content: effectivePrompt }
    ];
    const apiKey = await this.getApiKey();
    let subagentActive = true;

    try {
      const res = await runAgentSession({
        messages: subagentMessages,
        systemPrompt: this.buildSubagentSystemPrompt(role, mode),
        tools: subagentTools,
        model: subagentModel,
        baseUrl: settings.baseUrl,
        apiKey,
        temperature: settings.temperature,
        maxTokens: settings.maxTokens,
        extraHeaders: settings.extraHeaders,
        maxSteps: settings.subagentMaxSteps,
        maxConcurrency: Math.min(3, settings.maxParallelSubagents),
        signal,
        onStep: (step, maxSteps) => {
          if (!subagentActive || signal.aborted || this.activeRequestId !== requestId) {
            return;
          }
          subagentState.currentStep = step;
          subagentState.maxSteps = maxSteps;
          emitSubagentState('running');
        },
        executeToolCall: async (childTc, childSignal) => {
          const childUiToolCallId = `${uiToolCallId}::${crypto.randomUUID()}`;
          return this.executeWorkspaceToolCall(
            childTc,
            childUiToolCallId,
            settings,
            autoApproveEdits,
            childSignal,
            allowedTools,
            (childPayload, activeCheck) => {
              if (activeCheck && !activeCheck()) {
                return;
              }
              this.upsertSubagentToolCall(subagentState, childPayload);
              if (subagentActive && !signal.aborted && this.activeRequestId === requestId) {
                emitSubagentState('running');
              }
            },
            isActive
          );
        }
      });

      subagentActive = false;

      let finalText = res.content.trim();
      if (!finalText) {
        for (let i = subagentMessages.length - 1; i >= 0; i -= 1) {
          const msg = subagentMessages[i];
          if (msg.role === 'assistant' && typeof msg.content === 'string' && msg.content.trim()) {
            finalText = msg.content.trim();
            break;
          }
        }
      }
      if (!finalText) {
        const completedTools = subagentState.toolCalls
          .map((tc) => `- ${tc.summary}${tc.resultPreview ? `: ${tc.resultPreview}` : ''}`)
          .slice(0, 15);
        finalText = completedTools.length
          ? `Completed ${res.stepsRun} step(s) with no final prose summary. Tools run:\n${completedTools.join('\n')}`
          : `Completed ${res.stepsRun} step(s) with no output.`;
      }

      const summary =
        finalText.length > MAX_SUBAGENT_RESULT_CHARS
          ? `${finalText.slice(0, MAX_SUBAGENT_RESULT_CHARS)}\n\n[Truncated after ${MAX_SUBAGENT_RESULT_CHARS} chars]`
          : finalText;
      subagentState.limitReached = res.limitReached;
      subagentState.summaryText =
        finalText.length > MAX_SUBAGENT_UI_SUMMARY_CHARS
          ? `${finalText.slice(0, MAX_SUBAGENT_UI_SUMMARY_CHARS)}\n\n[Truncated]`
          : finalText;

      const toolCount = subagentState.toolCalls.length;
      const resultPreview = `${res.stepsRun} step${res.stepsRun === 1 ? '' : 's'}, ${toolCount} tool${toolCount === 1 ? '' : 's'}${res.limitReached ? ' (step limit)' : ''}`;
      emitSubagentState('done', resultPreview, false);

      return {
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify({
          ok: true,
          role,
          mode,
          model: subagentModel,
          ...(resolvedSkill ? { skill: resolvedSkill.name } : {}),
          ...(skillWarning ? { skill_warning: skillWarning } : {}),
          ...(modelWarning ? { model_warning: modelWarning } : {}),
          steps_run: res.stepsRun,
          limit_reached: res.limitReached,
          tools_used: toolCount,
          summary
        })
      };
    } catch (error) {
      subagentActive = false;
      const aborted = signal.aborted;
      const message = aborted
        ? 'Aborted'
        : error instanceof Error
          ? error.message
          : String(error);
      if (!subagentState.summaryText) {
        subagentState.summaryText = aborted ? 'Stopped by user.' : `Error: ${message}`;
      }
      emitSubagentState('error', message, true);
      if (aborted) {
        throw error;
      }
      return {
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify({
          ok: false,
          role,
          ...(modelWarning ? { model_warning: modelWarning } : {}),
          error: message
        })
      };
    }
  }

  private async resolveActiveSkills(
    skillIds: string[] | undefined,
    userDisplayText: string
  ): Promise<SkillInfo[]> {
    if (this.discoveredSkills.size === 0) {
      await this.refreshSkills();
    }

    const selected: SkillInfo[] = [];
    const seenIds = new Set<string>();

    for (const id of skillIds ?? []) {
      const skill = this.discoveredSkills.get(id);
      if (skill && !seenIds.has(skill.id)) {
        seenIds.add(skill.id);
        selected.push(skill);
      }
    }

    const slashMatch = /^\/([a-zA-Z0-9_.:-]+)[ \t]*(?:\r?\n|$)/.exec(
      userDisplayText.trim()
    );
    if (slashMatch) {
      const inlineSkill = this.skillsByLowerName.get(slashMatch[1].toLowerCase());
      if (inlineSkill && !seenIds.has(inlineSkill.id)) {
        seenIds.add(inlineSkill.id);
        selected.push(inlineSkill);
      }
    }

    return selected;
  }

  private async handleSendMessage(
    requestId: string,
    model: string,
    userContent: string,
    userDisplayText: string,
    attachmentMeta: UiAttachmentMeta[] | undefined,
    skillIds: string[] | undefined,
    agentMode: boolean,
    autoApproveEdits: boolean
  ): Promise<void> {
    this.abortActiveRequest();

    const controller = new AbortController();
    const runEpoch = this.sessionEpoch;
    this.activeAbortController = controller;
    this.activeRequestId = requestId;
    const isCurrentRun = () =>
      this.activeAbortController === controller &&
      this.activeRequestId === requestId;

    const settings = this.getSettings();

    const selectedSkills = await this.resolveActiveSkills(
      skillIds,
      userDisplayText
    );
    if (!this.isCurrentRun(controller, runEpoch)) {
      return;
    }

    let effectiveUserContent = userContent;
    if (selectedSkills.length > 0) {
      const skillBlocks: string[] = [];
      for (const skill of selectedSkills) {
        try {
          const instructions = await loadSkillContent(skill.filePath);
          skillBlocks.push(
            `<active_skill name="${escapeXmlAttribute(skill.name)}" scope="${escapeXmlAttribute(skill.scope)}" path="${escapeXmlAttribute(skill.filePath)}">\n${instructions}\n</active_skill>`
          );
        } catch {
          // Ignore unreadable skill file
        }
      }
      if (!this.isCurrentRun(controller, runEpoch)) {
        return;
      }
      if (skillBlocks.length > 0) {
        effectiveUserContent = `Follow the instructions in the active skill(s) below for this request.\n\n${skillBlocks.join('\n\n')}\n\n${userContent}`;
      }
    }

    if (!isCurrentRun()) {
      return;
    }

    if (!this.currentSessionId) {
      this.currentSessionId = crypto.randomUUID();
      this.currentSessionTitle = deriveSessionTitle(userDisplayText || userContent);
      this.currentSessionWorkspace =
        vscode.workspace.workspaceFolders?.[0]?.name;
      this.currentSessionCreatedAt = Date.now();
    } else if (
      this.conversationHistory.length === 0 &&
      !this.hasPersistedCurrentSession
    ) {
      this.currentSessionTitle = deriveSessionTitle(userDisplayText || userContent);
    }
    this.currentSessionModel = model;

    this.reconcileDanglingToolCalls('Aborted by user');

    const userUiMsg: UiChatMessage = {
      role: 'user',
      displayText: userDisplayText || userContent,
      attachments: attachmentMeta,
      skills: selectedSkills.length
        ? selectedSkills.map((s) => ({ name: s.name, scope: s.scope }))
        : undefined
    };
    const assistantUiMsg: UiChatMessage = {
      role: 'assistant',
      model,
      displayText: '',
      reasoning: '',
      error: '',
      toolCalls: []
    };

    this.uiMessages.push(userUiMsg, assistantUiMsg);
    this.conversationHistory.push({
      role: 'user',
      content: effectiveUserContent
    });

    if (!controller.signal.aborted) {
      await this.persistCurrentSession(false);
    }

    if (!this.isCurrentRun(controller, runEpoch) || !isCurrentRun()) {
      return;
    }

    await this.runAgentLoop(
      requestId,
      model,
      assistantUiMsg,
      settings,
      agentMode,
      autoApproveEdits,
      controller,
      runEpoch,
      userUiMsg
    );
  }

  private async handleContinueAgent(
    requestId: string,
    model: string,
    agentMode: boolean,
    autoApproveEdits: boolean
  ): Promise<void> {
    if (this.conversationHistory.length === 0) {
      this.postMessage({
        type: 'statusNotice',
        level: 'error',
        text: 'No active conversation to continue.'
      });
      return;
    }

    this.abortActiveRequest();

    const controller = new AbortController();
    const runEpoch = this.sessionEpoch;
    this.activeAbortController = controller;
    this.activeRequestId = requestId;

    const settings = this.getSettings();
    this.currentSessionModel = model;
    this.reconcileDanglingToolCalls('Aborted by user');

    const lastMsg = this.uiMessages[this.uiMessages.length - 1];
    let assistantUiMsg: UiChatMessage;
    if (lastMsg && lastMsg.role === 'assistant') {
      assistantUiMsg = lastMsg;
      assistantUiMsg.error = '';
      if (
        assistantUiMsg.displayText &&
        !assistantUiMsg.displayText.endsWith('\n\n')
      ) {
        assistantUiMsg.displayText += assistantUiMsg.displayText.endsWith('\n')
          ? '\n'
          : '\n\n';
      }
    } else {
      assistantUiMsg = {
        role: 'assistant',
        model,
        displayText: '',
        reasoning: '',
        error: '',
        toolCalls: []
      };
      this.uiMessages.push(assistantUiMsg);
    }

    await this.runAgentLoop(
      requestId,
      model,
      assistantUiMsg,
      settings,
      agentMode,
      autoApproveEdits,
      controller,
      runEpoch
    );
  }

  private async runAgentLoop(
    requestId: string,
    model: string,
    assistantUiMsg: UiChatMessage,
    settings: GatewaySettings,
    agentMode: boolean,
    autoApproveEdits: boolean,
    controller: AbortController,
    runEpoch: number,
    userUiMsg?: UiChatMessage
  ): Promise<void> {
    const isCurrentRun = () =>
      this.isCurrentRun(controller, runEpoch) &&
      this.activeRequestId === requestId;

    const apiKey = await this.getApiKey();
    if (!isCurrentRun()) {
      return;
    }

    const systemPrompt = this.buildSystemPrompt(
      settings.systemPrompt,
      agentMode,
      settings.enableSubagents
    );
    const maxSteps = agentMode ? settings.maxAgentSteps : 1;
    const tools = agentMode
      ? getAgentTools(settings.enableRunCommand, {
          enableSubagents: settings.enableSubagents
        })
      : undefined;

    if (!controller.signal.aborted) {
      this.postMessage({ type: 'streamStart', requestId, model });
    }

    try {
      if (controller.signal.aborted || !isCurrentRun()) {
        throw new Error('Generation stopped.');
      }

      const result = await runAgentSession({
        messages: this.conversationHistory,
        systemPrompt,
        tools,
        model,
        baseUrl: settings.baseUrl,
        apiKey,
        temperature: settings.temperature,
        maxTokens: settings.maxTokens,
        extraHeaders: settings.extraHeaders,
        maxSteps,
        maxConcurrency: settings.maxParallelSubagents,
        signal: controller.signal,
        onStep: (step, totalSteps) => {
          if (!isCurrentRun() || controller.signal.aborted) {
            return;
          }
          if (
            step > 1 &&
            assistantUiMsg.displayText &&
            !assistantUiMsg.displayText.endsWith('\n\n')
          ) {
            assistantUiMsg.displayText += assistantUiMsg.displayText.endsWith('\n')
              ? '\n'
              : '\n\n';
          }
          this.postMessage({
            type: 'agentStep',
            requestId,
            step,
            maxSteps: totalSteps
          });
        },
        onReasoning: (delta) => {
          if (!isCurrentRun() || controller.signal.aborted) {
            return;
          }
          assistantUiMsg.reasoning = (assistantUiMsg.reasoning ?? '') + delta;
          this.postMessage({ type: 'streamReasoning', requestId, delta });
        },
        onDelta: (delta) => {
          if (!isCurrentRun() || controller.signal.aborted) {
            return;
          }
          assistantUiMsg.displayText += delta;
          this.postMessage({ type: 'streamDelta', requestId, delta });
        },
        executeToolCall: async (toolCall, signal) => {
          if (!isCurrentRun() || signal.aborted) {
            throw new Error('Generation stopped.');
          }
          if (toolCall.function.name === 'run_subagent') {
            return this.executeSubagentToolCall(
              requestId,
              toolCall,
              model,
              assistantUiMsg,
              settings,
              autoApproveEdits,
              signal,
              isCurrentRun
            );
          }
          return this.executeSingleToolCall(
            requestId,
            toolCall,
            assistantUiMsg,
            settings,
            autoApproveEdits,
            signal,
            isCurrentRun
          );
        },
        onMessagesUpdated: async () => {
          if (!isCurrentRun() || controller.signal.aborted) {
            return;
          }
          await this.persistCurrentSession(false);
        }
      });

      if (!isCurrentRun()) {
        return;
      }

      if (result.limitReached) {
        this.postMessage({
          type: 'stepLimitReached',
          requestId,
          stepsRun: result.stepsRun,
          maxSteps
        });
      }
      this.postMessage({ type: 'streamEnd', requestId });
    } catch (error) {
      if (!isCurrentRun()) {
        return;
      }
      const aborted = controller.signal.aborted;
      const message = aborted
        ? 'Generation stopped.'
        : error instanceof Error
          ? error.message
          : String(error);

      this.reconcileDanglingToolCalls(aborted ? 'Aborted by user' : message);

      if (this.conversationHistory.at(-1)?.role === 'user') {
        this.conversationHistory.pop();
        if (userUiMsg) {
          this.transientFailedMessages.add(userUiMsg);
        }
        this.transientFailedMessages.add(assistantUiMsg);
      }
      assistantUiMsg.error = aborted ? 'Stopped by user.' : message;
      this.postMessage({
        type: 'streamError',
        requestId,
        error: message,
        aborted
      });
    } finally {
      if (isCurrentRun()) {
        this.clearPendingApprovals();
        await this.persistCurrentSession(true);
        if (isCurrentRun()) {
          this.activeAbortController = undefined;
          this.activeRequestId = undefined;
        }
      }
    }
  }

  private buildAttachmentFromEditor(
    editor: vscode.TextEditor,
    selectionOnly: boolean
  ): AttachedContext | undefined {
    const document = editor.document;
    const relativePath = vscode.workspace.asRelativePath(document.uri, false);
    const fileName = path.basename(document.fileName || relativePath || 'untitled');
    const rawText = selectionOnly
      ? document.getText(editor.selection)
      : document.getText();

    if (!rawText.trim()) {
      this.postMessage({
        type: 'statusNotice',
        level: 'error',
        text: 'Selected file or range is empty.'
      });
      return undefined;
    }

    let content = rawText;
    if (content.length > MAX_ATTACHMENT_CHARS) {
      content = `${content.slice(0, MAX_ATTACHMENT_CHARS)}\n\n[Truncated after ${MAX_ATTACHMENT_CHARS} characters]`;
    }

    let lineRange: string | undefined;
    if (selectionOnly) {
      const startLine = editor.selection.start.line + 1;
      const endLine = editor.selection.end.line + 1;
      lineRange = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
    }

    return {
      id: crypto.randomUUID(),
      label: lineRange ? `${fileName}:${lineRange}` : fileName,
      filePath: relativePath,
      languageId: document.languageId || 'text',
      content,
      lineRange
    };
  }

  private collectDiagnosticsForSelection(
    document: vscode.TextDocument,
    selection: vscode.Selection
  ): string {
    const diagnostics = vscode.languages
      .getDiagnostics(document.uri)
      .filter((diag) => diag.range.intersection(selection) !== undefined);

    if (diagnostics.length === 0) {
      return '';
    }

    return diagnostics
      .slice(0, 15)
      .map((diag) => {
        const line = diag.range.start.line + 1;
        const severity = vscode.DiagnosticSeverity[diag.severity] ?? 'Error';
        return `- Line ${line} [${severity}]: ${diag.message}`;
      })
      .join('\n');
  }

  private buildWebviewHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const cssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'media', 'webview.css')
    );
    const jsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'media', 'webview.js')
    );

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <title>AI Gateway Chat</title>
  <link rel="stylesheet" href="${cssUri.toString()}" />
</head>
<body>
  <div class="app-shell">
    <header class="topbar">
      <div class="topbar-title-wrap">
        <span id="chat-title" class="topbar-title is-placeholder" title="New Chat">New Chat</span>
      </div>
      <div class="header-actions">
        <button id="new-chat-btn" type="button" class="icon-btn" title="New chat" aria-label="New chat">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M8 3v10M3 8h10" />
          </svg>
        </button>
        <button id="history-toggle-btn" type="button" class="icon-btn" title="Chat history" aria-label="Chat history" aria-expanded="false" aria-controls="history-panel">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="8" cy="8" r="5.75" />
            <path d="M8 4.75V8l2.25 1.5" />
          </svg>
        </button>
        <button id="settings-toggle-btn" type="button" class="icon-btn" title="Gateway settings" aria-label="Gateway settings" aria-expanded="false" aria-controls="settings-panel">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M2.5 4.25h7M12.5 4.25h1M11 2.75v3" />
            <path d="M2.5 8h2M7.5 8h6M6 6.5v3" />
            <path d="M2.5 11.75h6M11.5 11.75h2M10 10.25v3" />
          </svg>
        </button>
      </div>
    </header>

    <section id="settings-panel" class="settings-panel hidden" aria-label="Gateway Settings">
      <div class="settings-field">
        <label for="base-url-input">Gateway Base URL</label>
        <input id="base-url-input" type="url" placeholder="http://localhost:11434/v1" />
      </div>
      <div class="settings-field">
        <label for="api-key-input">API Key <span id="api-key-badge" class="badge">Not set</span></label>
        <input id="api-key-input" type="password" placeholder="Enter new key to store in SecretStorage" autocomplete="off" />
      </div>
      <div class="settings-field">
        <label for="default-model-input">Default Model ID (optional)</label>
        <input id="default-model-input" type="text" placeholder="e.g. gpt-4o or gemini-2.5-pro" />
      </div>
      <div class="settings-grid">
        <div class="settings-field">
          <label for="max-agent-steps-input">Max Agent Steps (0 = ∞)</label>
          <input id="max-agent-steps-input" type="number" min="0" max="500" placeholder="25" />
        </div>
        <div class="settings-field">
          <label for="command-timeout-input">Cmd Timeout sec (0 = ∞)</label>
          <input id="command-timeout-input" type="number" min="0" max="3600" placeholder="120" />
        </div>
      </div>
      <div class="settings-grid">
        <div class="settings-field">
          <label for="max-parallel-subagents-input">Max Parallel Agents (1-8)</label>
          <input id="max-parallel-subagents-input" type="number" min="1" max="8" placeholder="3" />
        </div>
        <div class="settings-field">
          <label for="subagent-max-steps-input">Subagent Max Steps</label>
          <input id="subagent-max-steps-input" type="number" min="1" max="100" placeholder="12" />
        </div>
      </div>
      <div class="settings-buttons">
        <button id="save-settings-btn" type="button" class="primary-btn">Save &amp; Connect</button>
        <button id="clear-key-btn" type="button" class="secondary-btn">Clear Key</button>
      </div>
      <p id="connection-status" class="connection-status" role="status"></p>
    </section>

    <section id="history-panel" class="history-panel hidden" aria-label="Chat History">
      <div class="history-panel-header">
        <strong>Chat History</strong>
        <button id="clear-history-btn" type="button" class="chip-btn">Clear All</button>
      </div>
      <input id="history-search-input" type="text" placeholder="Filter saved chats by title, model, or workspace..." aria-label="Filter chat history" />
      <div id="history-list" class="history-list scroller"></div>
    </section>

    <div id="status-banner" class="status-banner hidden" role="status"></div>

    <main id="messages-list" class="messages-list scroller" aria-live="polite">
      <div id="empty-state" class="empty-state">
        <h2>AI Gateway Chat</h2>
        <p>Connected to any OpenAI-compatible gateway (CPAMP, CLIProxyAPI, Ollama, LiteLLM, vLLM).</p>
        <p class="hint">Switch modes below between <strong>Ask</strong> (chat only), <strong>Agent · Review</strong> (diff approvals), and <strong>Agent · Auto-edit</strong>.</p>
        <button id="empty-history-btn" type="button" class="secondary-btn empty-history-btn hidden">View Chat History</button>
      </div>
    </main>

    <footer class="composer-wrap">
      <div id="skill-picker-menu" class="skill-picker hidden" role="listbox" aria-label="Skills picker">
        <div class="skill-picker-header">
          <span id="skill-picker-count">Skills</span>
          <button id="refresh-skills-btn" type="button" class="icon-btn" title="Reload project &amp; global skills">↻</button>
        </div>
        <div id="skill-picker-list" class="skill-picker-list scroller"></div>
      </div>
      <form id="chat-form" class="chat-form">
        <div class="composer-box">
          <div id="attachments-row" class="attachments-row hidden"></div>
          <label for="prompt-input" class="visually-hidden">Chat prompt</label>
          <textarea id="prompt-input" placeholder="Describe a task — edits ask for approval... (/ for skills)" rows="2"></textarea>
          <div class="composer-toolbar">
            <div class="composer-controls">
              <button id="mode-menu-trigger" type="button" class="mode-trigger mode-agent" aria-haspopup="menu" aria-expanded="false" commandfor="mode-menu-popover" command="toggle-popover" title="Mode: Agent · Review — asks before writing or editing files">
                <span id="mode-trigger-icon" class="mode-trigger-icon" aria-hidden="true">
                  <svg class="mode-svg icon-ask" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M2.5 3.5h11a1 1 0 0 1 1 1v6.25a1 1 0 0 1-1 1H6.5L3.25 14v-2.25H2.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
                  </svg>
                  <svg class="mode-svg icon-agent" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M8 1.75 9.45 5.4 13.25 6.8 9.45 8.2 8 11.85 6.55 8.2 2.75 6.8 6.55 5.4Z" />
                    <path d="M12.75 11.25v2.5M11.5 12.5H14" />
                  </svg>
                  <svg class="mode-svg icon-agent-auto" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M9.25 1.75 3.75 8.75h4l-.9 5.5 5.4-7h-4l1-5.5Z" />
                  </svg>
                </span>
                <span id="mode-trigger-label" class="mode-trigger-label">Agent · Review</span>
                <svg class="mode-trigger-chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="m4.5 9.5 3.5-3.5 3.5 3.5" />
                </svg>
              </button>
              <div id="mode-menu-popover" popover="auto" class="mode-popover">
                <div id="mode-menu" focusgroup="menu nomemory" aria-labelledby="mode-menu-trigger">
                  <div class="mode-menu-header" aria-hidden="true">Mode</div>
                  <div role="group" aria-label="Interaction mode">
                    <button type="button" class="mode-option" role="menuitemradio" aria-checked="false" data-mode="ask">
                      <span class="mode-option-icon icon-ask" aria-hidden="true">
                        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M2.5 3.5h11a1 1 0 0 1 1 1v6.25a1 1 0 0 1-1 1H6.5L3.25 14v-2.25H2.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
                        </svg>
                      </span>
                      <span class="mode-option-body">
                        <span class="mode-option-top">
                          <span class="mode-option-title">Ask</span>
                          <span class="mode-option-tag">Chat only</span>
                        </span>
                        <span class="mode-option-desc">Answer questions without reading or editing workspace files.</span>
                      </span>
                    </button>
                    <button type="button" class="mode-option" role="menuitemradio" aria-checked="true" data-mode="agent">
                      <span class="mode-option-icon icon-agent" aria-hidden="true">
                        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M8 1.75 9.45 5.4 13.25 6.8 9.45 8.2 8 11.85 6.55 8.2 2.75 6.8 6.55 5.4Z" />
                          <path d="M12.75 11.25v2.5M11.5 12.5H14" />
                        </svg>
                      </span>
                      <span class="mode-option-body">
                        <span class="mode-option-top">
                          <span class="mode-option-title">Agent · Review</span>
                          <span class="mode-option-tag">Default</span>
                        </span>
                        <span class="mode-option-desc">Read workspace and ask for approval with diff previews before editing.</span>
                      </span>
                    </button>
                    <button type="button" class="mode-option" role="menuitemradio" aria-checked="false" data-mode="agent-auto">
                      <span class="mode-option-icon icon-agent-auto" aria-hidden="true">
                        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M9.25 1.75 3.75 8.75h4l-.9 5.5 5.4-7h-4l1-5.5Z" />
                        </svg>
                      </span>
                      <span class="mode-option-body">
                        <span class="mode-option-top">
                          <span class="mode-option-title">Agent · Auto-edit</span>
                          <span class="mode-option-tag tag-auto">Fast</span>
                        </span>
                        <span class="mode-option-desc">Auto-apply file writes &amp; edits. Deletes &amp; terminal commands still ask.</span>
                      </span>
                    </button>
                  </div>
                </div>
              </div>
              <button id="model-menu-trigger" type="button" class="model-trigger is-empty" aria-expanded="false" aria-controls="model-menu-popover" commandfor="model-menu-popover" command="toggle-popover" title="Select model">
                <span id="model-trigger-label" class="model-trigger-label">Select model</span>
                <svg class="model-trigger-chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="m4.5 9.5 3.5-3.5 3.5 3.5" />
                </svg>
              </button>
              <div id="model-menu-popover" popover="auto" class="model-popover" aria-label="Select model">
                <div class="model-popover-header">
                  <span class="model-popover-title">Model</span>
                  <button id="refresh-models-btn" type="button" class="icon-btn model-refresh-btn" title="Refresh models from gateway" aria-label="Refresh models">
                    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M13.25 8a5.25 5.25 0 1 1-1.35-3.52" />
                      <path d="M13.25 2.75v2.75H10.5" />
                    </svg>
                  </button>
                </div>
                <div class="model-search-wrap">
                  <input id="model-search-input" type="text" placeholder="Search or enter model ID..." aria-label="Search models or enter custom model ID" autocomplete="off" spellcheck="false" />
                </div>
                <div id="model-list" class="model-list scroller" role="listbox" aria-label="Available models"></div>
              </div>
              <span class="toolbar-divider" aria-hidden="true"></span>
              <button id="attach-skill-btn" type="button" class="toolbar-action-btn" title="Pick a project or global skill (or type / in prompt)" aria-label="Attach skill">
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M10.25 2.5 5.75 13.5" />
                  <path d="M3.5 5.5 2 8l1.5 2.5M12.5 5.5 14 8l-1.5 2.5" />
                </svg>
                <span>Skills</span>
              </button>
              <button id="attach-file-btn" type="button" class="toolbar-action-btn" title="Attach active editor file" aria-label="Attach active file">
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M9.5 2H4.25A1.25 1.25 0 0 0 3 3.25v9.5A1.25 1.25 0 0 0 4.25 14h7.5A1.25 1.25 0 0 0 13 12.75V5.5L9.5 2Z" />
                  <path d="M9.5 2v3.5H13M8 7.5v4M6 9.5h4" />
                </svg>
                <span>File</span>
              </button>
              <button id="attach-selection-btn" type="button" class="toolbar-action-btn" title="Attach current editor selection" aria-label="Attach selection">
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M5.5 4.25 2 8l3.5 3.75M10.5 4.25 14 8l-3.5 3.75" />
                </svg>
                <span>Selection</span>
              </button>
            </div>
            <div class="send-buttons">
              <button id="stop-btn" type="button" class="stop-btn hidden" title="Stop generation" aria-label="Stop generation">
                <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true">
                  <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" />
                </svg>
                <span>Stop</span>
              </button>
              <button id="send-btn" type="submit" class="primary-btn send-btn" title="Send message (Enter)" aria-label="Send message">
                <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M8 13V3.25M4 7l4-4 4 4" />
                </svg>
                <span>Send</span>
              </button>
            </div>
          </div>
        </div>
      </form>
    </footer>
  </div>
  <script nonce="${nonce}" src="${jsUri.toString()}"></script>
</body>
</html>`;
  }
}
