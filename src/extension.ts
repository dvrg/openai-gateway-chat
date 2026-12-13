import * as path from 'node:path';
import * as vscode from 'vscode';
import { ChatViewProvider } from './chatViewProvider.js';
import { SessionStore } from './sessionStore.js';
import { DiffPreviewProvider } from './workspaceTools.js';

export function activate(context: vscode.ExtensionContext): void {
  const diffProvider = new DiffPreviewProvider();
  const storageFile = path.join(context.globalStorageUri.fsPath, 'chat-history.json');
  const sessionStore = new SessionStore(storageFile);
  const provider = new ChatViewProvider(context, diffProvider, sessionStore);

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      DiffPreviewProvider.scheme,
      diffProvider
    ),
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: {
        retainContextWhenHidden: true
      }
    }),
    vscode.commands.registerCommand('aiGatewayChat.openChat', () =>
      provider.openSidebar()
    ),
    vscode.commands.registerCommand('aiGatewayChat.openHistory', () =>
      provider.openHistory()
    ),
    vscode.commands.registerCommand('aiGatewayChat.explainSelection', () =>
      provider.runPromptWithSelection('explain')
    ),
    vscode.commands.registerCommand('aiGatewayChat.refactorSelection', () =>
      provider.runPromptWithSelection('refactor')
    ),
    vscode.commands.registerCommand('aiGatewayChat.fixSelection', () =>
      provider.runPromptWithSelection('fix')
    ),
    vscode.commands.registerCommand('aiGatewayChat.setApiKey', () =>
      provider.promptForApiKey()
    ),
    vscode.commands.registerCommand('aiGatewayChat.clearApiKey', () =>
      provider.clearApiKey()
    ),
    vscode.commands.registerCommand('aiGatewayChat.refreshSkills', () =>
      provider.refreshSkills()
    )
  );
}

export function deactivate(): void {
  // No-op
}
