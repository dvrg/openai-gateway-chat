import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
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

function isInsideRoot(resolved: string, root: string): boolean {
  if (resolved === root) {
    return true;
  }
  const rootPrefix =
    root === path.parse(root).root || root.endsWith(path.sep)
      ? root
      : `${root}${path.sep}`;
  return resolved.startsWith(rootPrefix);
}

function matchRootBasename(trimmed: string, root: string): string | null {
  const base = path.basename(root);
  if (!base) {
    return null;
  }
  const normalized = trimmed.replace(/^(?:\.[\\/])+/, '');
  if (normalized === base) {
    return '.';
  }
  if (normalized.startsWith(`${base}/`) || normalized.startsWith(`${base}\\`)) {
    return normalized.slice(base.length + 1) || '.';
  }
  return null;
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
      if (isInsideRoot(resolved, root)) {
        const rel = path.relative(root, resolved) || '.';
        return { absPath: resolved, relPath: rel, rootPath: root };
      }
    }
    throw new Error(
      `Access denied: path "${inputPath}" is outside the open workspace folder.`
    );
  }

  if (normalizedRoots.length > 1) {
    for (const root of normalizedRoots) {
      const candidate = path.resolve(root, trimmed);
      if (isInsideRoot(candidate, root) && fs.existsSync(candidate)) {
        const rel = path.relative(root, candidate) || '.';
        return { absPath: candidate, relPath: rel, rootPath: root };
      }
    }

    const basenameMatches: Array<{ root: string; candidate: string }> = [];
    for (const root of normalizedRoots) {
      const subPath = matchRootBasename(trimmed, root);
      if (subPath !== null) {
        const candidate = path.resolve(root, subPath);
        if (!isInsideRoot(candidate, root)) {
          throw new Error(
            `Access denied: relative path "${inputPath}" escapes the workspace root.`
          );
        }
        basenameMatches.push({ root, candidate });
      }
    }
    if (basenameMatches.length > 0) {
      const existing = basenameMatches.find((m) => fs.existsSync(m.candidate));
      const chosen = existing ?? basenameMatches[0];
      const rel = path.relative(chosen.root, chosen.candidate) || '.';
      return {
        absPath: chosen.candidate,
        relPath: rel,
        rootPath: chosen.root
      };
    }
  }

  const primaryRoot = normalizedRoots[0];
  const resolved = path.resolve(primaryRoot, trimmed);
  if (!isInsideRoot(resolved, primaryRoot)) {
    throw new Error(
      `Access denied: relative path "${inputPath}" escapes the workspace root.`
    );
  }

  const rel = path.relative(primaryRoot, resolved) || '.';
  return { absPath: resolved, relPath: rel, rootPath: primaryRoot };
}

async function canonicalizePathWithAncestors(
  targetPath: string,
  depth = 0
): Promise<string> {
  if (depth > 40) {
    throw new Error(`Too many levels of symbolic links resolving "${targetPath}".`);
  }

  let current = path.resolve(targetPath);
  const trailingSegments: string[] = [];

  while (true) {
    try {
      const real = await fsPromises.realpath(current);
      return trailingSegments.length > 0
        ? path.join(real, ...trailingSegments.reverse())
        : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP') {
        throw new Error(`Too many levels of symbolic links resolving "${targetPath}".`);
      }
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }

      // Resolve dangling symlinks instead of skipping past them to a parent directory.
      try {
        const stat = await fsPromises.lstat(current);
        if (stat.isSymbolicLink()) {
          const rawTarget = await fsPromises.readlink(current);
          const nextTarget = path.resolve(path.dirname(current), rawTarget);
          const resolvedLinkTarget = await canonicalizePathWithAncestors(
            nextTarget,
            depth + 1
          );
          return trailingSegments.length > 0
            ? path.join(resolvedLinkTarget, ...trailingSegments.reverse())
            : resolvedLinkTarget;
        }
      } catch (lstatErr) {
        const lstatCode = (lstatErr as NodeJS.ErrnoException)?.code;
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          throw lstatErr;
        }
      }

      const parent = path.dirname(current);
      if (parent === current) {
        return trailingSegments.length > 0
          ? path.join(current, ...trailingSegments.reverse())
          : current;
      }
      trailingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

export async function resolveRealPathInsideRoots(
  inputPath: string,
  workspaceRoots: string[]
): Promise<ResolvedWorkspacePath> {
  const resolved = resolvePathInsideRoots(inputPath, workspaceRoots);
  const normalizedRoots = workspaceRoots.map((r) => path.resolve(r));
  const realRoots = await Promise.all(
    normalizedRoots.map((root) => canonicalizePathWithAncestors(root))
  );
  const realTarget = await canonicalizePathWithAncestors(resolved.absPath);

  const insideAnyRealRoot = realRoots.some((realRoot) =>
    isInsideRoot(realTarget, realRoot)
  );
  if (!insideAnyRealRoot) {
    throw new Error(
      `Access denied: path "${inputPath}" resolves outside the open workspace folder.`
    );
  }

  return resolved;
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
