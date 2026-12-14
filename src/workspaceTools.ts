import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as vscode from 'vscode';
import type { ToolDefinition, ToolPreviewBlock } from './types.js';
import {
  applyTextEdit,
  detectLanguageFromPath,
  guessFilenameFromLanguage,
  isReadOnlyToolName,
  resolveRealPathInsideRoots,
  truncatePreviewCode
} from './workspaceHelpers.js';

const PREVIEW_SCHEME = 'ai-gateway-preview';
const DEFAULT_EXCLUDE_GLOB = '{**/node_modules/**,**/.git/**,**/dist/**,**/build/**,**/.next/**}';
const MAX_READ_CHARS = 32_000;
const MAX_READ_FILE_BYTES = 5 * 1024 * 1024;
const MAX_DIFF_PREVIEW_ENTRIES = 50;
const MAX_COMMAND_OUTPUT_CHARS = 16_000;
const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;
const SIGKILL_ESCALATION_MS = 500;
const FORCE_SETTLE_GRACE_MS = 50;

export class DiffPreviewProvider implements vscode.TextDocumentContentProvider {
  public static readonly scheme = PREVIEW_SCHEME;

  private readonly contents = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.emitter.event;

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }

  public registerContent(labelPath: string, content: string): vscode.Uri {
    const id = crypto.randomUUID();
    const safePath = labelPath.replace(/^\/+/, '');
    const uri = vscode.Uri.parse(`${PREVIEW_SCHEME}:/${id}/${encodeURIComponent(safePath)}`);
    const key = uri.toString();
    if (!this.contents.has(key)) {
      while (this.contents.size >= MAX_DIFF_PREVIEW_ENTRIES) {
        const oldestKey = this.contents.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.contents.delete(oldestKey);
      }
    }
    this.contents.set(key, content);
    this.emitter.fire(uri);
    return uri;
  }

  public async openProposedDiff(
    existingUri: vscode.Uri | null,
    proposedContent: string,
    relPath: string,
    title: string
  ): Promise<void> {
    const rightUri = this.registerContent(relPath, proposedContent);
    const leftUri = existingUri ?? this.registerContent(`${relPath}.empty`, '');
    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title, {
      preview: true
    });
  }
}

const READ_ONLY_AGENT_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description:
        'List files in the open workspace matching an optional glob pattern.',
      parameters: {
        type: 'object',
        properties: {
          glob: {
            type: 'string',
            description: 'Optional glob pattern relative to workspace root (default "**/*").'
          },
          max_results: {
            type: 'integer',
            description: 'Maximum number of file paths to return (default 100, max 300).'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Read the contents of a workspace file, optionally bounded by 1-based line numbers.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Workspace-relative or absolute path inside the workspace.'
          },
          start_line: {
            type: 'integer',
            description: 'Optional 1-based start line.'
          },
          end_line: {
            type: 'integer',
            description: 'Optional 1-based end line.'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search text or regex across workspace files.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Text or regular expression to search for.'
          },
          glob: {
            type: 'string',
            description: 'Optional file glob filter (default "**/*").'
          },
          is_regex: {
            type: 'boolean',
            description: 'Treat query as a regular expression (default false).'
          },
          max_results: {
            type: 'integer',
            description: 'Maximum matching lines to return (default 50, max 150).'
          }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_diagnostics',
      description:
        'Read compiler/linter errors and warnings from the IDE for a file or the whole workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Optional workspace file path to filter diagnostics.'
          }
        }
      }
    }
  }
];

const WRITE_AGENT_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        'Create a new file or completely overwrite an existing file inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Workspace-relative or workspace-scoped file path.'
          },
          content: {
            type: 'string',
            description: 'Full UTF-8 file contents to write.'
          }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        'Make a targeted search-and-replace edit in an existing workspace file.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Workspace file path to edit.'
          },
          old_text: {
            type: 'string',
            description: 'Exact existing snippet to replace.'
          },
          new_text: {
            type: 'string',
            description: 'Replacement text.'
          },
          replace_all: {
            type: 'boolean',
            description: 'Replace all occurrences instead of requiring a unique match.'
          }
        },
        required: ['path', 'old_text', 'new_text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: 'Move a workspace file to trash/delete it.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Workspace file path to delete.'
          }
        },
        required: ['path']
      }
    }
  }
];

const RUN_COMMAND_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'run_command',
    description:
      'Execute a shell command inside the workspace directory (always prompts user for approval).',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command to execute.'
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory relative to the workspace.'
        }
      },
      required: ['command']
    }
  }
};

export const RUN_SUBAGENT_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'run_subagent',
    description:
      'Delegate a focused, self-contained subtask to an isolated subagent in this session. Emit multiple read-only run_subagent calls in the same turn to investigate or review different areas in parallel. Subagents do not see prior chat history, so include all needed file paths and requirements in prompt.',
    parameters: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          description:
            'Distinct 2-5 word specialist role title (e.g. "Security Auditor", "Test Researcher", "API Tracer").'
        },
        prompt: {
          type: 'string',
          description:
            'Self-contained task instructions, relevant file paths/context, and what concise output to return.'
        },
        mode: {
          type: 'string',
          enum: ['read-only', 'write'],
          description:
            'Tool access for the subagent: "read-only" (default, runs concurrently with other read-only subagents) or "write" (can edit files and runs sequentially).'
        },
        model: {
          type: 'string',
          description:
            'Optional gateway model ID override for this subagent. Omit model to inherit the active parent model unless the user explicitly requested a different available gateway model.'
        },
        skill: {
          type: 'string',
          description:
            'Optional discovered skill name (without leading "/") whose instructions should be loaded into the subagent.'
        }
      },
      required: ['role', 'prompt']
    }
  }
};

export interface GetAgentToolsOptions {
  readOnly?: boolean;
  enableSubagents?: boolean;
}

export { isReadOnlyToolName };

export function getAgentTools(
  enableRunCommand: boolean,
  options?: GetAgentToolsOptions
): ToolDefinition[] {
  if (options?.readOnly) {
    return [...READ_ONLY_AGENT_TOOLS];
  }
  const tools = [...READ_ONLY_AGENT_TOOLS, ...WRITE_AGENT_TOOLS];
  if (enableRunCommand) {
    tools.push(RUN_COMMAND_TOOL);
  }
  if (options?.enableSubagents) {
    tools.push(RUN_SUBAGENT_TOOL);
  }
  return tools;
}

export type ApprovalPolicy = 'none' | 'edit' | 'always';

export interface PreparedToolCall {
  name: string;
  summary: string;
  argsPreview: string;
  preview?: ToolPreviewBlock[];
  approvalPolicy: ApprovalPolicy;
  canPreviewDiff: boolean;
  previewDiff?: () => Promise<void>;
  run: (signal?: AbortSignal) => Promise<{
    output: Record<string, unknown>;
    resultPreview: string;
  }>;
}

function getWorkspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

async function readTextFile(uri: vscode.Uri): Promise<string> {
  const bytes = await vscode.workspace.fs.readFile(uri);
  return Buffer.from(bytes).toString('utf8');
}

async function writeTextFileAndReveal(
  uri: vscode.Uri,
  content: string
): Promise<void> {
  const parentUri = vscode.Uri.file(path.dirname(uri.fsPath));
  await vscode.workspace.fs.createDirectory(parentUri);
  await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, {
    preview: false,
    preserveFocus: true
  });
}

function formatArgsPreview(args: Record<string, unknown>): string {
  const sanitized: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 600) {
      sanitized[k] = `${v.slice(0, 600)}\n... (${v.length} chars)`;
    } else {
      sanitized[k] = v;
    }
  }
  return JSON.stringify(sanitized, null, 2);
}

export async function prepareToolExecution(
  name: string,
  args: Record<string, unknown>,
  diffProvider: DiffPreviewProvider,
  enableRunCommand: boolean,
  commandTimeoutSeconds = DEFAULT_COMMAND_TIMEOUT_SECONDS,
  allowedToolNames?: ReadonlySet<string>
): Promise<PreparedToolCall> {
  if (allowedToolNames && !allowedToolNames.has(name)) {
    throw new Error(`Tool "${name}" is not permitted in this agent mode.`);
  }
  const roots = getWorkspaceRoots();
  const argsPreview = formatArgsPreview(args);
  const jsonPreviewBlock = (label: string): ToolPreviewBlock[] => [
    { label, language: 'json', code: argsPreview, kind: 'json' }
  ];

  switch (name) {
    case 'list_files': {
      const glob =
        typeof args.glob === 'string' && args.glob.trim()
          ? args.glob.trim()
          : '**/*';
      const maxResults =
        typeof args.max_results === 'number' && args.max_results > 0
          ? Math.min(300, Math.floor(args.max_results))
          : 100;

      return {
        name,
        summary: `List files (${glob})`,
        argsPreview,
        preview: jsonPreviewBlock(name),
        approvalPolicy: 'none',
        canPreviewDiff: false,
        run: async () => {
          if (!roots.length) {
            throw new Error(
              `No workspace folder is open in ${vscode.env.appName || 'the IDE'}. Open a folder first.`
            );
          }
          const uris = await vscode.workspace.findFiles(
            glob,
            DEFAULT_EXCLUDE_GLOB,
            maxResults
          );
          const files = uris
            .map((u) => vscode.workspace.asRelativePath(u, false))
            .sort((a, b) => a.localeCompare(b));
          return {
            output: { ok: true, count: files.length, files },
            resultPreview: `${files.length} file(s)`
          };
        }
      };
    }

    case 'read_file': {
      const rawPath = typeof args.path === 'string' ? args.path : '';
      const resolved = await resolveRealPathInsideRoots(rawPath, roots);
      const startLine =
        typeof args.start_line === 'number' && args.start_line >= 1
          ? Math.floor(args.start_line)
          : undefined;
      const endLine =
        typeof args.end_line === 'number' && args.end_line >= 1
          ? Math.floor(args.end_line)
          : undefined;

      if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
        throw new Error(
          `Invalid line range: start_line (${startLine}) cannot be greater than end_line (${endLine}).`
        );
      }

      return {
        name,
        summary: `Read ${resolved.relPath}`,
        argsPreview,
        preview: jsonPreviewBlock(name),
        approvalPolicy: 'none',
        canPreviewDiff: false,
        run: async () => {
          await resolveRealPathInsideRoots(resolved.absPath, roots);
          const uri = vscode.Uri.file(resolved.absPath);
          const stat = await vscode.workspace.fs.stat(uri);
          if (stat.size > MAX_READ_FILE_BYTES) {
            throw new Error(
              `File "${resolved.relPath}" is too large to read (${stat.size} bytes; max ${MAX_READ_FILE_BYTES} bytes).`
            );
          }
          const bytes = await vscode.workspace.fs.readFile(uri);
          const buffer = Buffer.from(bytes);
          if (buffer.includes(0)) {
            throw new Error(
              `Cannot read binary file "${resolved.relPath}" (contains NUL bytes).`
            );
          }
          const fullText = buffer.toString('utf8');
          const lines = fullText.split(/\r?\n/);
          const from = startLine ? Math.max(1, startLine) : 1;

          if (from > lines.length) {
            return {
              output: {
                ok: true,
                path: resolved.relPath,
                start_line: from,
                end_line: lines.length,
                total_lines: lines.length,
                truncated: false,
                content: ''
              },
              resultPreview: `${resolved.relPath} (0 lines)`
            };
          }

          const to = endLine ? Math.min(lines.length, endLine) : lines.length;
          const selectedLines = lines.slice(from - 1, to);
          const slice = selectedLines.join('\n');
          const truncated = slice.length > MAX_READ_CHARS;
          const content = truncated
            ? `${slice.slice(0, MAX_READ_CHARS)}\n\n[Truncated after ${MAX_READ_CHARS} chars]`
            : slice;

          return {
            output: {
              ok: true,
              path: resolved.relPath,
              start_line: from,
              end_line: to,
              total_lines: lines.length,
              truncated,
              content
            },
            resultPreview: `${resolved.relPath} (${selectedLines.length} lines)`
          };
        }
      };
    }

    case 'search_files': {
      const query = typeof args.query === 'string' ? args.query : '';
      if (!query.trim()) {
        throw new Error('search_files query cannot be empty.');
      }
      const glob =
        typeof args.glob === 'string' && args.glob.trim()
          ? args.glob.trim()
          : '**/*';
      const isRegex = Boolean(args.is_regex);
      const maxResults =
        typeof args.max_results === 'number' && args.max_results > 0
          ? Math.min(150, Math.floor(args.max_results))
          : 50;

      return {
        name,
        summary: `Search "${query}"`,
        argsPreview,
        preview: jsonPreviewBlock(name),
        approvalPolicy: 'none',
        canPreviewDiff: false,
        run: async (signal) => {
          if (!roots.length) {
            throw new Error(
              `No workspace folder is open in ${vscode.env.appName || 'the IDE'}. Open a folder first.`
            );
          }
          if (signal?.aborted) {
            throw new Error('Generation stopped.');
          }
          const regex = isRegex ? new RegExp(query, 'i') : null;
          const needle = query.toLowerCase();
          const uris = await vscode.workspace.findFiles(
            glob,
            DEFAULT_EXCLUDE_GLOB,
            500
          );
          const matches: Array<{ path: string; line: number; text: string }> = [];

          for (const uri of uris) {
            if (signal?.aborted) {
              throw new Error('Generation stopped.');
            }
            if (matches.length >= maxResults) {
              break;
            }
            let text: string;
            try {
              const stat = await vscode.workspace.fs.stat(uri);
              if (stat.size > 512_000) {
                continue;
              }
              text = await readTextFile(uri);
            } catch {
              continue;
            }
            if (signal?.aborted) {
              throw new Error('Generation stopped.');
            }
            if (text.includes('\u0000')) {
              continue;
            }

            const lines = text.split(/\r?\n/);
            const rel = vscode.workspace.asRelativePath(uri, false);
            for (let i = 0; i < lines.length; i += 1) {
              const lineText = lines[i];
              const hit = regex
                ? regex.test(lineText)
                : lineText.toLowerCase().includes(needle);
              if (hit) {
                matches.push({
                  path: rel,
                  line: i + 1,
                  text: lineText.trim().slice(0, 240)
                });
                if (matches.length >= maxResults) {
                  break;
                }
              }
            }
          }

          return {
            output: { ok: true, count: matches.length, matches },
            resultPreview: `${matches.length} match(es)`
          };
        }
      };
    }

    case 'get_diagnostics': {
      const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
      const resolved = rawPath
        ? await resolveRealPathInsideRoots(rawPath, roots)
        : null;

      return {
        name,
        summary: resolved
          ? `Diagnostics for ${resolved.relPath}`
          : 'Workspace diagnostics',
        argsPreview,
        preview: jsonPreviewBlock(name),
        approvalPolicy: 'none',
        canPreviewDiff: false,
        run: async () => {
          const entries = resolved
            ? [
                [
                  vscode.Uri.file(resolved.absPath),
                  vscode.languages.getDiagnostics(vscode.Uri.file(resolved.absPath))
                ] as const
              ]
            : vscode.languages.getDiagnostics();

          const items: Array<{
            path: string;
            line: number;
            severity: string;
            message: string;
          }> = [];

          for (const [uri, diags] of entries) {
            for (const diag of diags) {
              if (items.length >= 100) {
                break;
              }
              items.push({
                path: vscode.workspace.asRelativePath(uri, false),
                line: diag.range.start.line + 1,
                severity: vscode.DiagnosticSeverity[diag.severity] ?? 'Error',
                message: diag.message
              });
            }
          }

          return {
            output: { ok: true, count: items.length, diagnostics: items },
            resultPreview: `${items.length} diagnostic(s)`
          };
        }
      };
    }

    case 'write_file': {
      const rawPath = typeof args.path === 'string' ? args.path : '';
      const content = typeof args.content === 'string' ? args.content : '';
      const resolved = await resolveRealPathInsideRoots(rawPath, roots);
      const targetUri = vscode.Uri.file(resolved.absPath);
      const exists = await fileExists(targetUri);
      const lang = detectLanguageFromPath(resolved.relPath);
      const totalLines = content.split(/\r?\n/).length;
      const truncated = truncatePreviewCode(content);
      const preview: ToolPreviewBlock[] = [
        {
          label: resolved.relPath,
          language: lang,
          code: truncated.text,
          kind: 'code',
          note:
            truncated.truncatedLines > 0
              ? `… +${truncated.truncatedLines} more lines (click Preview Diff for full file)`
              : `${totalLines} line${totalLines === 1 ? '' : 's'}`
        }
      ];

      return {
        name,
        summary: `${exists ? 'Overwrite' : 'Create'} ${resolved.relPath}`,
        argsPreview,
        preview,
        approvalPolicy: 'edit',
        canPreviewDiff: true,
        previewDiff: async () => {
          await diffProvider.openProposedDiff(
            exists ? targetUri : null,
            content,
            resolved.relPath,
            `${exists ? 'Overwrite' : 'Create'}: ${resolved.relPath}`
          );
        },
        run: async () => {
          await resolveRealPathInsideRoots(resolved.absPath, roots);
          await writeTextFileAndReveal(targetUri, content);
          const lineCount = content.split(/\r?\n/).length;
          return {
            output: {
              ok: true,
              action: exists ? 'overwritten' : 'created',
              path: resolved.relPath,
              lines: lineCount
            },
            resultPreview: `${exists ? 'Overwrote' : 'Created'} ${resolved.relPath} (${lineCount} lines)`
          };
        }
      };
    }

    case 'edit_file': {
      const rawPath = typeof args.path === 'string' ? args.path : '';
      const oldText = typeof args.old_text === 'string' ? args.old_text : '';
      const newText = typeof args.new_text === 'string' ? args.new_text : '';
      const replaceAll = Boolean(args.replace_all);
      const resolved = await resolveRealPathInsideRoots(rawPath, roots);
      const targetUri = vscode.Uri.file(resolved.absPath);

      const original = await readTextFile(targetUri);
      const preparedHash = crypto
        .createHash('sha256')
        .update(original, 'utf8')
        .digest('hex');
      const { updated, replacements } = applyTextEdit(
        original,
        oldText,
        newText,
        replaceAll
      );
      const lang = detectLanguageFromPath(resolved.relPath);
      const oldTrunc = truncatePreviewCode(oldText, 40, 2000);
      const newTrunc = truncatePreviewCode(newText, 40, 2000);
      const preview: ToolPreviewBlock[] = [
        {
          label: `Remove · ${resolved.relPath}`,
          language: lang,
          code: oldTrunc.text,
          kind: 'remove',
          note:
            oldTrunc.truncatedLines > 0
              ? `… +${oldTrunc.truncatedLines} more lines`
              : undefined
        },
        {
          label: `Add · ${resolved.relPath}`,
          language: lang,
          code: newTrunc.text,
          kind: 'add',
          note:
            newTrunc.truncatedLines > 0
              ? `… +${newTrunc.truncatedLines} more lines`
              : undefined
        }
      ];

      return {
        name,
        summary: `Edit ${resolved.relPath}`,
        argsPreview,
        preview,
        approvalPolicy: 'edit',
        canPreviewDiff: true,
        previewDiff: async () => {
          await diffProvider.openProposedDiff(
            targetUri,
            updated,
            resolved.relPath,
            `Edit: ${resolved.relPath}`
          );
        },
        run: async () => {
          await resolveRealPathInsideRoots(resolved.absPath, roots);
          const currentContent = await readTextFile(targetUri);
          const currentHash = crypto
            .createHash('sha256')
            .update(currentContent, 'utf8')
            .digest('hex');

          let finalUpdated = updated;
          let finalReplacements = replacements;
          if (currentHash !== preparedHash) {
            try {
              const reapplied = applyTextEdit(
                currentContent,
                oldText,
                newText,
                replaceAll
              );
              finalUpdated = reapplied.updated;
              finalReplacements = reapplied.replacements;
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err);
              throw new Error(
                `Edit conflict in ${resolved.relPath}: file changed on disk since edit was prepared (${reason})`
              );
            }
          }

          await writeTextFileAndReveal(targetUri, finalUpdated);
          return {
            output: {
              ok: true,
              path: resolved.relPath,
              replacements: finalReplacements
            },
            resultPreview: `Edited ${resolved.relPath} (${finalReplacements} replacement${finalReplacements === 1 ? '' : 's'})`
          };
        }
      };
    }

    case 'delete_file': {
      const rawPath = typeof args.path === 'string' ? args.path : '';
      const resolved = await resolveRealPathInsideRoots(rawPath, roots);
      const targetUri = vscode.Uri.file(resolved.absPath);
      if (!(await fileExists(targetUri))) {
        throw new Error(`File not found: ${resolved.relPath}`);
      }

      return {
        name,
        summary: `Delete ${resolved.relPath}`,
        argsPreview,
        preview: jsonPreviewBlock(name),
        approvalPolicy: 'always',
        canPreviewDiff: false,
        run: async () => {
          await resolveRealPathInsideRoots(resolved.absPath, roots);
          await vscode.workspace.fs.delete(targetUri, {
            recursive: false,
            useTrash: true
          });
          return {
            output: { ok: true, deleted: resolved.relPath },
            resultPreview: `Deleted ${resolved.relPath}`
          };
        }
      };
    }

    case 'run_command': {
      if (!enableRunCommand) {
        throw new Error('run_command is disabled in settings (aiGatewayChat.enableRunCommand).');
      }
      const command = typeof args.command === 'string' ? args.command.trim() : '';
      if (!command) {
        throw new Error('command cannot be empty.');
      }
      const cwdArg = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '.';
      const resolvedCwd = await resolveRealPathInsideRoots(cwdArg, roots);

      const preview: ToolPreviewBlock[] = [
        {
          label:
            cwdArg === '.'
              ? 'Shell command'
              : `Shell command (${resolvedCwd.relPath})`,
          language: 'bash',
          code: command,
          kind: 'code'
        }
      ];

      return {
        name,
        summary: `Run: ${command}`,
        argsPreview,
        preview,
        approvalPolicy: 'always',
        canPreviewDiff: false,
        run: async (signal) => {
          if (signal?.aborted) {
            throw new Error('Command aborted before execution.');
          }
          await resolveRealPathInsideRoots(resolvedCwd.absPath, roots);
          return runShellCommand(
            command,
            resolvedCwd.absPath,
            commandTimeoutSeconds,
            signal
          );
        }
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function runShellCommand(
  command: string,
  cwd: string,
  timeoutSeconds: number,
  signal?: AbortSignal
): Promise<{ output: Record<string, unknown>; resultPreview: string }> {
  if (signal?.aborted) {
    throw new Error('Command aborted before execution.');
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      env: process.env,
      detached: process.platform !== 'win32'
    });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let terminated = false;
    let settled = false;
    let exitCode: number | null = null;
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
    let forceSettleTimer: ReturnType<typeof setTimeout> | undefined;

    const appendText = (current: string, text: string): string => {
      if (!text || current.length >= MAX_COMMAND_OUTPUT_CHARS) {
        return current;
      }
      const next = current + text;
      return next.length > MAX_COMMAND_OUTPUT_CHARS
        ? `${next.slice(0, MAX_COMMAND_OUTPUT_CHARS)}\n[Truncated]`
        : next;
    };

    const killProcessTree = (sig: NodeJS.Signals) => {
      if (!child.pid) {
        return;
      }
      if (process.platform === 'win32') {
        try {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true
          });
        } catch {
          // Ignore kill errors if process already exited.
        }
        return;
      }
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // Process or group already exited.
        }
      }
    };

    const clearAllTimers = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (sigkillTimer !== undefined) {
        clearTimeout(sigkillTimer);
        sigkillTimer = undefined;
      }
      if (forceSettleTimer !== undefined) {
        clearTimeout(forceSettleTimer);
        forceSettleTimer = undefined;
      }
    };

    const finish = (code: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearAllTimers();
      signal?.removeEventListener('abort', onAbort);
      stdout = appendText(stdout, stdoutDecoder.end());
      stderr = appendText(stderr, stderrDecoder.end());
      resolve({
        output: {
          ok: code === 0 && !timedOut && !aborted,
          exit_code: code,
          timed_out: timedOut,
          aborted,
          stdout,
          stderr
        },
        resultPreview: timedOut
          ? `Timed out after ${timeoutSeconds}s`
          : aborted
            ? 'Aborted'
            : `Exit code ${code ?? 'unknown'}`
      });
    };

    const terminate = (reason: 'timeout' | 'abort') => {
      if (terminated || settled) {
        return;
      }
      terminated = true;
      if (reason === 'timeout') {
        timedOut = true;
      } else {
        aborted = true;
      }
      killProcessTree('SIGTERM');
      sigkillTimer = setTimeout(() => {
        if (settled) {
          return;
        }
        killProcessTree('SIGKILL');
        forceSettleTimer = setTimeout(() => {
          if (settled) {
            return;
          }
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(exitCode);
        }, FORCE_SETTLE_GRACE_MS);
      }, SIGKILL_ESCALATION_MS);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendText(stdout, stdoutDecoder.write(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendText(stderr, stderrDecoder.write(chunk));
    });

    const timer =
      timeoutSeconds > 0
        ? setTimeout(() => {
            terminate('timeout');
          }, timeoutSeconds * 1000)
        : undefined;

    const onAbort = () => {
      terminate('abort');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('exit', (code) => {
      exitCode = code;
    });

    child.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearAllTimers();
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}

export async function createFileFromCodeInteractive(
  code: string,
  language?: string
): Promise<void> {
  const roots = getWorkspaceRoots();
  const suggestedName = guessFilenameFromLanguage(language);

  if (roots.length > 0) {
    const input = await vscode.window.showInputBox({
      title: 'AI Gateway: Save Code to New File',
      prompt: 'Enter a workspace-relative path (parent folders will be created automatically).',
      value: suggestedName,
      ignoreFocusOut: true
    });

    if (input === undefined) {
      return;
    }

    try {
      const resolved = await resolveRealPathInsideRoots(input, roots);
      const uri = vscode.Uri.file(resolved.absPath);
      if (await fileExists(uri)) {
        const confirm = await vscode.window.showWarningMessage(
          `File "${resolved.relPath}" already exists. Overwrite it?`,
          { modal: true },
          'Overwrite'
        );
        if (confirm !== 'Overwrite') {
          return;
        }
      }
      await writeTextFileAndReveal(uri, code);
      vscode.window.showInformationMessage(`AI Gateway: Saved ${resolved.relPath}`);
    } catch (error) {
      vscode.window.showErrorMessage(
        error instanceof Error ? error.message : String(error)
      );
    }
    return;
  }

  const targetUri = await vscode.window.showSaveDialog({
    title: 'AI Gateway: Save Code to File',
    defaultUri: vscode.Uri.file(suggestedName)
  });
  if (!targetUri) {
    return;
  }

  await writeTextFileAndReveal(targetUri, code);
  vscode.window.showInformationMessage(`AI Gateway: Saved ${targetUri.fsPath}`);
}
