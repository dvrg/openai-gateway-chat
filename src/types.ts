export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  arguments?: string;
}

export interface ChatMessage {
  role: ChatRole;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface GatewayModel {
  id: string;
  ownedBy?: string;
}

export interface GatewaySettings {
  baseUrl: string;
  defaultModel: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  extraHeaders: Record<string, string>;
  maxAgentSteps: number;
  commandTimeoutSeconds: number;
  enableRunCommand: boolean;
  enableSubagents: boolean;
  maxParallelSubagents: number;
  subagentMaxSteps: number;
}

export interface AttachedContext {
  id: string;
  label: string;
  filePath: string;
  languageId: string;
  content: string;
  lineRange?: string;
}

export type EditorCodeAction = 'explain' | 'refactor' | 'fix';

export interface QueuedActionPrompt {
  prompt: string;
  attachment?: AttachedContext;
}

export type ToolExecutionStatus =
  | 'running'
  | 'awaiting_approval'
  | 'done'
  | 'rejected'
  | 'error';

export interface UiAttachmentMeta {
  label: string;
  filePath: string;
  lineRange?: string;
}

export interface ToolPreviewBlock {
  label: string;
  language: string;
  code: string;
  kind?: 'code' | 'remove' | 'add' | 'json';
  note?: string;
}

export type SubagentMode = 'read-only' | 'write';

export interface UiSubagentToolCall {
  toolCallId: string;
  name: string;
  summary: string;
  argsPreview: string;
  preview?: ToolPreviewBlock[];
  status: ToolExecutionStatus;
  approvalId?: string;
  canPreviewDiff?: boolean;
  resultPreview?: string;
}

export interface UiSubagentState {
  role: string;
  mode: SubagentMode;
  model: string;
  skill?: string;
  prompt: string;
  currentStep: number;
  maxSteps: number;
  limitReached?: boolean;
  toolCalls: UiSubagentToolCall[];
  summaryText?: string;
}

export interface UiToolCall {
  toolCallId: string;
  name: string;
  summary: string;
  argsPreview: string;
  preview?: ToolPreviewBlock[];
  status: ToolExecutionStatus;
  resultPreview?: string;
  subagent?: UiSubagentState;
}

export type SkillScope = 'project' | 'global';

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  scope: SkillScope;
  source: string;
  filePath: string;
  dirPath: string;
}

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  scope: SkillScope;
  source: string;
}

export interface UiChatMessage {
  role: 'user' | 'assistant';
  model?: string;
  displayText: string;
  reasoning?: string;
  error?: string;
  attachments?: UiAttachmentMeta[];
  skills?: Array<{ name: string; scope: SkillScope }>;
  toolCalls?: UiToolCall[];
}

export interface ChatSession {
  id: string;
  title: string;
  model: string;
  workspaceName?: string;
  createdAt: number;
  updatedAt: number;
  uiMessages: UiChatMessage[];
  apiMessages: ChatMessage[];
}

export interface ChatSessionSummary {
  id: string;
  title: string;
  model: string;
  workspaceName?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

export type WebviewToExtensionMessage =
  | { type: 'ready' }
  | {
      type: 'saveSettings';
      baseUrl: string;
      defaultModel: string;
      apiKey?: string;
      clearApiKey?: boolean;
      maxAgentSteps?: number;
      commandTimeoutSeconds?: number;
      maxParallelSubagents?: number;
      subagentMaxSteps?: number;
    }
  | { type: 'refreshModels'; baseUrl?: string }
  | {
      type: 'sendMessage';
      requestId: string;
      model: string;
      userContent: string;
      userDisplayText: string;
      attachmentMeta?: UiAttachmentMeta[];
      skillIds?: string[];
      agentMode: boolean;
      autoApproveEdits: boolean;
    }
  | {
      type: 'continueAgent';
      requestId: string;
      model: string;
      agentMode: boolean;
      autoApproveEdits: boolean;
    }
  | { type: 'newChat' }
  | { type: 'listHistory' }
  | { type: 'loadSession'; sessionId: string }
  | { type: 'deleteSession'; sessionId: string }
  | { type: 'clearHistory' }
  | { type: 'refreshSkills' }
  | { type: 'stopGeneration'; requestId?: string }
  | { type: 'toolApprovalResponse'; approvalId: string; approved: boolean }
  | { type: 'previewToolDiff'; approvalId: string }
  | { type: 'createFileFromCode'; code: string; language?: string }
  | { type: 'attachActiveFile' }
  | { type: 'attachSelection' }
  | { type: 'insertCode'; code: string }
  | { type: 'openExternal'; url: string };

export type ExtensionToWebviewMessage =
  | {
      type: 'init';
      settings: Omit<GatewaySettings, 'extraHeaders'>;
      hasApiKey: boolean;
    }
  | {
      type: 'settingsSaved';
      settings: Omit<GatewaySettings, 'extraHeaders'>;
      hasApiKey: boolean;
    }
  | {
      type: 'modelsLoaded';
      models: GatewayModel[];
      resolvedUrl: string;
    }
  | {
      type: 'modelsError';
      error: string;
    }
  | {
      type: 'attachmentAdded';
      attachment: AttachedContext;
    }
  | {
      type: 'statusNotice';
      level: 'info' | 'error';
      text: string;
    }
  | {
      type: 'historyUpdated';
      sessions: ChatSessionSummary[];
      activeSessionId: string | null;
    }
  | {
      type: 'sessionLoaded';
      session: {
        id: string;
        title: string;
        model: string;
        uiMessages: UiChatMessage[];
      };
    }
  | { type: 'sessionCleared' }
  | { type: 'openHistoryPanel' }
  | { type: 'skillsLoaded'; skills: SkillSummary[] }
  | {
      type: 'streamStart';
      requestId: string;
      model: string;
    }
  | {
      type: 'agentStep';
      requestId: string;
      step: number;
      maxSteps: number;
    }
  | {
      type: 'stepLimitReached';
      requestId: string;
      stepsRun: number;
      maxSteps: number;
    }
  | {
      type: 'streamReasoning';
      requestId: string;
      delta: string;
    }
  | {
      type: 'streamDelta';
      requestId: string;
      delta: string;
    }
  | {
      type: 'toolCallUpdate';
      requestId: string;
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
    }
  | {
      type: 'streamEnd';
      requestId: string;
    }
  | {
      type: 'streamError';
      requestId: string;
      error: string;
      aborted?: boolean;
    }
  | {
      type: 'triggerPrompt';
      prompt: string;
      attachment?: AttachedContext;
    };
