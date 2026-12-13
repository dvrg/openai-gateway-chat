import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { SkillInfo, SkillScope } from './types.js';

export interface ParsedSkillFrontmatter {
  name: string;
  description: string;
  body: string;
}

function unquoteYamlString(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\"/g, '"').replace(/\\n/g, '\n')
      : inner.replace(/''/g, "'");
  }
  return trimmed;
}

function firstBodyParagraphLine(body: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('---')) {
      continue;
    }
    return line.length > 160 ? `${line.slice(0, 157)}…` : line;
  }
  return '';
}

export function parseSkillFrontmatter(
  markdown: string,
  fallbackName: string
): ParsedSkillFrontmatter {
  const clean = markdown.replace(/^\uFEFF/, '');
  const match =
    /^---[ \t]*\r?\n(?:---[ \t]*(?:\r?\n([\s\S]*))?|([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?)$/.exec(
      clean
    );

  if (!match) {
    const body = clean.trim();
    return {
      name: fallbackName,
      description: firstBodyParagraphLine(body),
      body
    };
  }

  const yamlText = match[2] ?? '';
  const yamlLines = yamlText ? yamlText.split(/\r?\n/) : [];
  const body = (match[1] ?? match[3] ?? '').trim();
  const fields: Record<string, string> = {};

  for (let i = 0; i < yamlLines.length; i += 1) {
    const line = yamlLines[i];
    const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kvMatch) {
      continue;
    }

    const key = kvMatch[1].toLowerCase();
    const rawVal = kvMatch[2].trim();

    if (/^[|>][+-]?$/.test(rawVal)) {
      const isFolded = rawVal.startsWith('>');
      const blockLines: string[] = [];
      let blockIndent: number | null = null;

      while (i + 1 < yamlLines.length) {
        const nextLine = yamlLines[i + 1];
        if (!nextLine.trim()) {
          blockLines.push('');
          i += 1;
          continue;
        }
        const indentMatch = /^(\s+)(.*)$/.exec(nextLine);
        if (!indentMatch) {
          break;
        }
        if (blockIndent === null) {
          blockIndent = indentMatch[1].length;
        }
        if (indentMatch[1].length < blockIndent) {
          break;
        }
        blockLines.push(nextLine.slice(blockIndent));
        i += 1;
      }

      const joined = isFolded
        ? blockLines.map((l) => l.trim()).filter(Boolean).join(' ')
        : blockLines.join('\n').trim();
      fields[key] = joined.trim();
    } else {
      fields[key] = unquoteYamlString(rawVal);
    }
  }

  const name = fields.name?.trim() || fallbackName;
  const description = fields.description?.trim() || firstBodyParagraphLine(body);
  return { name, description, body };
}

export function expandHome(inputPath: string, homeDir: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === '~') {
    return homeDir;
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

interface SkillScanRoot {
  dir: string;
  scope: SkillScope;
  source: string;
}

async function listPluginSkillRoots(
  pluginsDir: string,
  scope: SkillScope,
  sourcePrefix: string
): Promise<SkillScanRoot[]> {
  const roots: SkillScanRoot[] = [];
  let entries: string[];
  try {
    entries = await fs.readdir(pluginsDir);
  } catch {
    return roots;
  }

  for (const pluginName of entries.sort()) {
    const pluginPath = path.join(pluginsDir, pluginName);
    try {
      const stat = await fs.stat(pluginPath);
      if (!stat.isDirectory()) {
        continue;
      }
      const skillsSubdir = path.join(pluginPath, 'skills');
      const skillsStat = await fs.stat(skillsSubdir);
      if (skillsStat.isDirectory()) {
        roots.push({
          dir: skillsSubdir,
          scope,
          source: `${sourcePrefix} (${pluginName})`
        });
      }
    } catch {
      // Ignore missing or unreadable plugin directories
    }
  }

  return roots;
}

export interface DiscoverSkillsOptions {
  workspaceRoots: string[];
  homeDir: string;
  extraPaths?: string[];
}

export async function discoverSkills(
  options: DiscoverSkillsOptions
): Promise<SkillInfo[]> {
  const scanRoots: SkillScanRoot[] = [];

  for (const rawRoot of options.workspaceRoots) {
    const root = path.resolve(rawRoot);
    scanRoots.push(
      { dir: path.join(root, '.agents', 'skills'), scope: 'project', source: 'project (.agents)' },
      { dir: path.join(root, '.agent', 'skills'), scope: 'project', source: 'project (.agent)' },
      { dir: path.join(root, '.gemini', 'skills'), scope: 'project', source: 'project (.gemini)' },
      { dir: path.join(root, '.claude', 'skills'), scope: 'project', source: 'project (.claude)' }
    );
    const projectPluginRoots = await listPluginSkillRoots(
      path.join(root, '.agents', 'plugins'),
      'project',
      'project plugin'
    );
    scanRoots.push(...projectPluginRoots);
  }

  const home = path.resolve(options.homeDir);
  scanRoots.push(
    { dir: path.join(home, '.gemini', 'config', 'skills'), scope: 'global', source: 'global (~/.gemini)' },
    { dir: path.join(home, '.agents', 'skills'), scope: 'global', source: 'global (~/.agents)' },
    { dir: path.join(home, '.gemini', 'antigravity', 'skills'), scope: 'global', source: 'global (antigravity)' },
    { dir: path.join(home, '.claude', 'skills'), scope: 'global', source: 'global (~/.claude)' },
    { dir: path.join(home, '.codex', 'skills'), scope: 'global', source: 'global (~/.codex)' }
  );

  const globalPluginRoots = await listPluginSkillRoots(
    path.join(home, '.gemini', 'config', 'plugins'),
    'global',
    'plugin'
  );
  scanRoots.push(...globalPluginRoots);

  for (const extra of options.extraPaths ?? []) {
    const expanded = expandHome(extra, home);
    if (expanded) {
      scanRoots.push({
        dir: path.resolve(expanded),
        scope: 'global',
        source: 'custom'
      });
    }
  }

  const seenRealPaths = new Set<string>();
  const seenNames = new Set<string>();
  const discovered: SkillInfo[] = [];

  for (const scanRoot of scanRoots) {
    let entries: string[];
    try {
      entries = await fs.readdir(scanRoot.dir);
    } catch {
      continue;
    }

    for (const entryName of entries.sort()) {
      if (entryName.startsWith('.')) {
        continue;
      }

      const skillDir = path.join(scanRoot.dir, entryName);
      try {
        const dirStat = await fs.stat(skillDir);
        if (!dirStat.isDirectory()) {
          continue;
        }

        const skillFile = path.join(skillDir, 'SKILL.md');
        const fileStat = await fs.stat(skillFile);
        if (!fileStat.isFile()) {
          continue;
        }

        const realFile = await fs.realpath(skillFile);
        if (seenRealPaths.has(realFile)) {
          continue;
        }

        const rawMarkdown = await fs.readFile(realFile, 'utf8');
        const parsed = parseSkillFrontmatter(rawMarkdown, entryName);
        const lowerName = parsed.name.toLowerCase();
        if (seenNames.has(lowerName)) {
          continue;
        }

        seenRealPaths.add(realFile);
        seenNames.add(lowerName);

        discovered.push({
          id: `${scanRoot.scope}:${lowerName}`,
          name: parsed.name,
          description: parsed.description,
          scope: scanRoot.scope,
          source: scanRoot.source,
          filePath: realFile,
          dirPath: path.dirname(realFile)
        });
      } catch {
        // Ignore broken symlinks or unreadable entries
      }
    }
  }

  discovered.sort((a, b) => {
    if (a.scope !== b.scope) {
      return a.scope === 'project' ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  return discovered;
}

export async function loadSkillContent(
  filePath: string,
  maxChars = 24_000
): Promise<string> {
  const raw = await fs.readFile(filePath, 'utf8');
  if (raw.length <= maxChars) {
    return raw;
  }
  return `${raw.slice(0, maxChars)}\n\n[Truncated after ${maxChars} characters]`;
}
