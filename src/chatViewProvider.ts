import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { fetchModels, streamChatCompletion } from './gatewayClient.js';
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
  ToolCall,
  ToolExecutionStatus,
  ToolPreviewBlock,
  UiAttachmentMeta,
  UiChatMessage,
  UiToolCall,
  WebviewToExtensionMessage
} from './types.js';
import {
  normalizeCommandTimeoutSeconds,
  normalizeMaxAgentSteps
} from './workspaceHelpers.js';
import {
  createFileFromCodeInteractive,
  DiffPreviewProvider,
  getAgentTools,
  prepareToolExecution
} from './workspaceTools.js';

const API_KEY_SECRET = 'aiGatewayChat.apiKey';
const MAX_ATTACHMENT_CHARS = 32_000;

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
  private readonly discoveredSkills = new Map<string, SkillInfo>();
  private readonly skillsByLowerName = new Map<string, SkillInfo>();

  private readonly pendingApprovals = new Map<string, PendingApproval>();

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
      enableRunCommand: config.get<boolean>('enableRunCommand', true)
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
        enableRunCommand: settings.enableRunCommand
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

  private cloneUiMessages(
    finalize: boolean,
    includeTransient = true
  ): UiChatMessage[] {
    return this.uiMessages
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
                  : tc.status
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
        this.uiMessages = loaded.uiMessages.map((m) => ({
          ...m,
          attachments: m.attachments ? [...m.attachments] : undefined,
          toolCalls: m.toolCalls ? m.toolCalls.map((tc) => ({ ...tc })) : undefined
        }));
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
          this.abortActiveRequest();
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
      this.postMessage({ type: 'modelsLoaded', models, resolvedUrl });
    } catch (error) {
      if (requestSeq !== this.modelsRequestSeq || controller.signal.aborted) {
        return;
      }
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
    if (this.activeAbortController) {
      this.activeAbortController.abort();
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

  private buildSystemPrompt(basePrompt: string, agentMode: boolean): string {
    const trimmed = basePrompt.trim();
    if (!agentMode) {
      return trimmed;
    }

    const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const workspaceNote = roots.length
      ? `Open workspace root(s): ${roots.join(', ')}.`
      : 'No workspace folder is currently open (mutating workspace tools will fail unless a folder is opened).';

    const agentGuidance = [
      `You are running in Agent Mode inside ${vscode.env.appName || 'the IDE'} with workspace tools.`,
      workspaceNote,
      'Always use workspace-relative paths when calling tools.',
      'Inspect existing files with list_files, read_file, or search_files before modifying them.',
      'Use write_file to create new files (or overwrite whole files) and edit_file for targeted replacements.',
      'After creating or editing files, summarize what changed concisely.'
    ].join('\n');

    return trimmed ? `${trimmed}\n\n${agentGuidance}` : agentGuidance;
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
    },
    isActive?: () => boolean
  ): void {
    if (isActive && !isActive()) {
      return;
    }
    this.upsertUiToolCall(assistantUiMsg, {
      toolCallId: payload.toolCallId,
      name: payload.name,
      summary: payload.summary,
      argsPreview: payload.argsPreview,
      preview: payload.preview,
      status: payload.status,
      resultPreview: payload.resultPreview
    });
    this.postMessage({
      type: 'toolCallUpdate',
      requestId,
      ...payload
    });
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
      this.emitToolUpdate(requestId, assistantUiMsg, {
        toolCallId: toolCall.id,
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
        settings.commandTimeoutSeconds
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emitToolUpdate(requestId, assistantUiMsg, {
        toolCallId: toolCall.id,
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

    const needsApproval =
      prepared.approvalPolicy === 'always' ||
      (prepared.approvalPolicy === 'edit' && !autoApproveEdits);

    if (needsApproval) {
      const approvalId = crypto.randomUUID();
      this.emitToolUpdate(requestId, assistantUiMsg, {
        toolCallId: toolCall.id,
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
        this.emitToolUpdate(requestId, assistantUiMsg, {
          toolCallId: toolCall.id,
          name: prepared.name,
          summary: prepared.summary,
          argsPreview: prepared.argsPreview,
          preview: prepared.preview,
          status: 'rejected',
          resultPreview: signal.aborted ? 'Aborted' : 'Rejected by user'
        }, isActive);
        return {
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify({ ok: false, error: 'Rejected by user' })
        };
      }
    }

    this.emitToolUpdate(requestId, assistantUiMsg, {
      toolCallId: toolCall.id,
      name: prepared.name,
      summary: prepared.summary,
      argsPreview: prepared.argsPreview,
      preview: prepared.preview,
      status: 'running'
    }, isActive);

    try {
      const { output, resultPreview } = await prepared.run(signal);
      const status = output.ok === false ? 'error' : 'done';
      this.emitToolUpdate(requestId, assistantUiMsg, {
        toolCallId: toolCall.id,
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
      this.emitToolUpdate(requestId, assistantUiMsg, {
        toolCallId: toolCall.id,
        name: prepared.name,
        summary: prepared.summary,
        argsPreview: prepared.argsPreview,
        preview: prepared.preview,
        status: 'error',
        resultPreview: message
      }, isActive);
      return {
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify({ ok: false, error: message })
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

    await this.persistCurrentSession(false);
    if (!this.isCurrentRun(controller, runEpoch)) {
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
    const apiKey = await this.getApiKey();
    if (!this.isCurrentRun(controller, runEpoch)) {
      return;
    }

    const systemPrompt = this.buildSystemPrompt(settings.systemPrompt, agentMode);
    const maxSteps = agentMode ? settings.maxAgentSteps : 1;
    const tools = agentMode ? getAgentTools(settings.enableRunCommand) : undefined;

    this.postMessage({ type: 'streamStart', requestId, model });

    try {
      let step = 0;
      while (maxSteps === 0 || step < maxSteps) {
        step += 1;
        if (controller.signal.aborted || !this.isCurrentRun(controller, runEpoch)) {
          throw new Error('Generation stopped.');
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
        this.postMessage({ type: 'agentStep', requestId, step, maxSteps });

        const requestMessages: ChatMessage[] = [];
        if (systemPrompt) {
          requestMessages.push({ role: 'system', content: systemPrompt });
        }
        requestMessages.push(...this.conversationHistory);

        const result = await streamChatCompletion({
          baseUrl: settings.baseUrl,
          apiKey,
          model,
          messages: requestMessages,
          temperature: settings.temperature,
          maxTokens: settings.maxTokens,
          extraHeaders: settings.extraHeaders,
          tools,
          signal: controller.signal,
          onReasoning: (delta) => {
            if (!this.isCurrentRun(controller, runEpoch)) {
              return;
            }
            assistantUiMsg.reasoning = (assistantUiMsg.reasoning ?? '') + delta;
            this.postMessage({ type: 'streamReasoning', requestId, delta });
          },
          onDelta: (delta) => {
            if (!this.isCurrentRun(controller, runEpoch)) {
              return;
            }
            assistantUiMsg.displayText += delta;
            this.postMessage({ type: 'streamDelta', requestId, delta });
          }
        });

        if (!this.isCurrentRun(controller, runEpoch)) {
          return;
        }

        if (!agentMode || result.toolCalls.length === 0) {
          this.conversationHistory.push({
            role: 'assistant',
            content: result.content
          });
          this.postMessage({ type: 'streamEnd', requestId });
          return;
        }

        this.conversationHistory.push({
          role: 'assistant',
          content: result.content || null,
          tool_calls: result.toolCalls
        });

        for (const toolCall of result.toolCalls) {
          if (controller.signal.aborted || !this.isCurrentRun(controller, runEpoch)) {
            throw new Error('Generation stopped.');
          }
          const toolMessage = await this.executeSingleToolCall(
            requestId,
            toolCall,
            assistantUiMsg,
            settings,
            autoApproveEdits,
            controller.signal,
            () => this.isCurrentRun(controller, runEpoch)
          );
          if (!this.isCurrentRun(controller, runEpoch)) {
            return;
          }
          this.conversationHistory.push(toolMessage);
          if (!controller.signal.aborted) {
            await this.persistCurrentSession(false);
            if (!this.isCurrentRun(controller, runEpoch)) {
              return;
            }
          }
        }
      }

      if (!this.isCurrentRun(controller, runEpoch)) {
        return;
      }

      this.postMessage({
        type: 'stepLimitReached',
        requestId,
        stepsRun: step,
        maxSteps
      });
      this.postMessage({ type: 'streamEnd', requestId });
    } catch (error) {
      if (!this.isCurrentRun(controller, runEpoch)) {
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
      if (this.isCurrentRun(controller, runEpoch)) {
        this.clearPendingApprovals();
        await this.persistCurrentSession(true);
        if (this.isCurrentRun(controller, runEpoch)) {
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
