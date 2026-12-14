import * as path from 'node:path';

export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'list_files',
  'read_file',
  'search_files',
  'get_diagnostics'
]);

export function isReadOnlyToolName(name: string): boolean {
  return READ_ONLY_TOOL_NAMES.has(name);
}

export interface ResolvedWorkspacePath {
  absPath: string;
  relPath: string;
  rootPath: string;
}

export function resolvePathInsideRoots(
  inputPath: string,
  workspaceRoots: string[]
): ResolvedWorkspacePath {
  if (!workspaceRoots.length) {
    throw new Error(
      'No workspace folder is open in the IDE. Open a folder first.'
    );
  }

  const trimmed = inputPath.trim();
  if (!trimmed) {
    throw new Error('File path cannot be empty.');
  }

  const normalizedRoots = workspaceRoots.map((r) => path.resolve(r));
  const isAbs = path.isAbsolute(trimmed);

  if (isAbs) {
    const resolved = path.resolve(trimmed);
    for (const root of normalizedRoots) {
      if (resolved === root || resolved.startsWith(root + path.sep)) {
        const rel = path.relative(root, resolved) || '.';
        return { absPath: resolved, relPath: rel, rootPath: root };
      }
    }
    throw new Error(
      `Access denied: path "${inputPath}" is outside the open workspace folder.`
    );
  }

  const primaryRoot = normalizedRoots[0];
  const resolved = path.resolve(primaryRoot, trimmed);
  if (resolved !== primaryRoot && !resolved.startsWith(primaryRoot + path.sep)) {
    throw new Error(
      `Access denied: relative path "${inputPath}" escapes the workspace root.`
    );
  }

  const rel = path.relative(primaryRoot, resolved) || '.';
  return { absPath: resolved, relPath: rel, rootPath: primaryRoot };
}

export function applyTextEdit(
  original: string,
  oldText: string,
  newText: string,
  replaceAll = false
): { updated: string; replacements: number } {
  if (!oldText) {
    throw new Error('old_text cannot be empty.');
  }

  const parts = original.split(oldText);
  const count = parts.length - 1;

  if (count === 0) {
    throw new Error(
      'old_text was not found in file. Call read_file to inspect exact file contents.'
    );
  }

  if (count > 1 && !replaceAll) {
    throw new Error(
      `old_text matched ${count} places. Provide more surrounding context or set replace_all: true.`
    );
  }

  if (replaceAll) {
    return {
      updated: parts.join(newText),
      replacements: count
    };
  }

  const index = original.indexOf(oldText);
  return {
    updated:
      original.slice(0, index) +
      newText +
      original.slice(index + oldText.length),
    replacements: 1
  };
}

const LANGUAGE_FILENAMES: Record<string, string> = {
  ts: 'snippet.ts',
  typescript: 'snippet.ts',
  tsx: 'Component.tsx',
  typescriptreact: 'Component.tsx',
  js: 'snippet.js',
  javascript: 'snippet.js',
  jsx: 'Component.jsx',
  javascriptreact: 'Component.jsx',
  py: 'script.py',
  python: 'script.py',
  html: 'index.html',
  css: 'styles.css',
  scss: 'styles.scss',
  json: 'data.json',
  md: 'notes.md',
  markdown: 'notes.md',
  go: 'main.go',
  rs: 'main.rs',
  rust: 'main.rs',
  sh: 'script.sh',
  bash: 'script.sh',
  zsh: 'script.sh',
  yaml: 'config.yaml',
  yml: 'config.yaml',
  sql: 'query.sql'
};

export function guessFilenameFromLanguage(language?: string): string {
  const key = (language ?? '').trim().toLowerCase();
  return LANGUAGE_FILENAMES[key] ?? 'untitled.txt';
}

export function normalizeMaxAgentSteps(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(500, Math.floor(value));
}

export function normalizeCommandTimeoutSeconds(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(3600, Math.floor(value));
}

export function normalizeMaxParallelSubagents(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 3;
  }
  return Math.min(8, Math.max(1, Math.floor(value)));
}

export function normalizeSubagentMaxSteps(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 12;
  }
  return Math.min(100, Math.max(1, Math.floor(value)));
}

const EXTENSION_LANGUAGES: Record<string, string> = {
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
  '.py': 'python',
  '.css': 'css',
  '.scss': 'scss',
  '.html': 'html',
  '.htm': 'html',
  '.svg': 'svg',
  '.xml': 'xml',
  '.json': 'json',
  '.jsonc': 'json',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.go': 'go',
  '.rs': 'rust',
  '.sql': 'sql'
};

export function detectLanguageFromPath(filePath?: string): string {
  const ext = path.extname((filePath ?? '').trim()).toLowerCase();
  return EXTENSION_LANGUAGES[ext] ?? 'text';
}

export function truncatePreviewCode(
  code: string,
  maxLines = 80,
  maxChars = 4000
): { text: string; truncatedLines: number } {
  const lines = code.split(/\r?\n/);
  const kept: string[] = [];
  let charCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    if (i >= maxLines) {
      return {
        text: kept.join('\n'),
        truncatedLines: lines.length - i
      };
    }
    const line = lines[i];
    const nextChars = charCount + (kept.length > 0 ? 1 : 0) + line.length;
    if (nextChars > maxChars) {
      if (kept.length === 0) {
        kept.push(line.slice(0, maxChars));
        return {
          text: kept.join('\n'),
          truncatedLines: lines.length - 1
        };
      }
      return {
        text: kept.join('\n'),
        truncatedLines: lines.length - i
      };
    }
    kept.push(line);
    charCount = nextChars;
  }

  return {
    text: kept.join('\n'),
    truncatedLines: 0
  };
}
