import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ChatSession, ChatSessionSummary } from './types.js';

export function deriveSessionTitle(firstPrompt: string): string {
  const collapsed = firstPrompt.trim().replace(/\s+/g, ' ');
  if (!collapsed) {
    return 'Untitled chat';
  }
  if (collapsed.length <= 64) {
    return collapsed;
  }
  return `${collapsed.slice(0, 64).trimEnd()}…`;
}

function isValidSession(entry: unknown): entry is ChatSession {
  if (!entry || typeof entry !== 'object') {
    return false;
  }
  const obj = entry as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    obj.id.length > 0 &&
    typeof obj.title === 'string' &&
    typeof obj.model === 'string' &&
    typeof obj.createdAt === 'number' &&
    typeof obj.updatedAt === 'number' &&
    Array.isArray(obj.uiMessages) &&
    Array.isArray(obj.apiMessages)
  );
}

function isValidSummary(entry: unknown): entry is ChatSessionSummary {
  if (!entry || typeof entry !== 'object') {
    return false;
  }
  const obj = entry as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    obj.id.length > 0 &&
    typeof obj.title === 'string' &&
    typeof obj.model === 'string' &&
    typeof obj.createdAt === 'number' &&
    typeof obj.updatedAt === 'number' &&
    typeof obj.messageCount === 'number' &&
    (obj.workspaceName === undefined || typeof obj.workspaceName === 'string')
  );
}

function isEnoentError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: unknown }).code === 'ENOENT'
  );
}

export class SessionStore {
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storageFilePath: string,
    private readonly maxSessions = 100
  ) {}

  public toSummary(session: ChatSession): ChatSessionSummary {
    return {
      id: session.id,
      title: session.title,
      model: session.model,
      workspaceName: session.workspaceName,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: session.uiMessages.length
    };
  }

  public async loadAll(): Promise<ChatSession[]> {
    const entries = await this.readIndexEntries();
    const sessions: ChatSession[] = [];

    for (const entry of entries) {
      if (isValidSession(entry)) {
        sessions.push(entry);
      } else {
        const loaded = await this.readSessionFile(entry.id);
        if (loaded) {
          sessions.push(loaded);
        }
      }
    }

    return sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public async listSummaries(): Promise<ChatSessionSummary[]> {
    const entries = await this.readIndexEntries();
    return entries
      .map((entry) => (isValidSession(entry) ? this.toSummary(entry) : entry))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public async getSession(id: string): Promise<ChatSession | undefined> {
    const entries = await this.readIndexEntries();
    const match = entries.find((entry) => entry.id === id);
    if (!match) {
      return undefined;
    }
    if (isValidSession(match)) {
      return match;
    }
    return this.readSessionFile(id);
  }

  public upsertSession(session: ChatSession): Promise<ChatSessionSummary[]> {
    return this.enqueueWrite(async () => {
      const existingEntries = await this.readIndexEntries();
      const legacyById = new Map<string, ChatSession>();
      const otherSummaries: ChatSessionSummary[] = [];

      for (const entry of existingEntries) {
        if (entry.id === session.id) {
          continue;
        }
        if (isValidSession(entry)) {
          legacyById.set(entry.id, entry);
          otherSummaries.push(this.toSummary(entry));
        } else {
          otherSummaries.push(entry);
        }
      }

      const limit = Math.max(1, this.maxSessions);
      const sorted = [this.toSummary(session), ...otherSummaries].sort(
        (a, b) => b.updatedAt - a.updatedAt
      );
      const kept = sorted.slice(0, limit);
      const evicted = sorted.slice(limit);
      const keptIds = new Set(kept.map((s) => s.id));

      if (keptIds.has(session.id)) {
        const filePath = this.sessionFilePath(session.id);
        if (!filePath) {
          throw new Error(`Invalid session id: ${session.id}`);
        }
        await this.writeFileAtomic(filePath, JSON.stringify(session));
      }

      for (const [legacyId, legacySession] of legacyById) {
        if (!keptIds.has(legacyId)) {
          continue;
        }
        const filePath = this.sessionFilePath(legacyId);
        if (filePath) {
          await this.writeFileAtomic(filePath, JSON.stringify(legacySession));
        }
      }

      await this.writeFileAtomic(this.storageFilePath, JSON.stringify(kept));

      for (const item of evicted) {
        await this.deleteSessionFile(item.id);
      }

      return kept;
    });
  }

  public deleteSession(id: string): Promise<ChatSessionSummary[]> {
    return this.enqueueWrite(async () => {
      const existingEntries = await this.readIndexEntries();
      const remainingSummaries: ChatSessionSummary[] = [];

      for (const entry of existingEntries) {
        if (entry.id === id) {
          continue;
        }
        if (isValidSession(entry)) {
          const filePath = this.sessionFilePath(entry.id);
          if (filePath) {
            await this.writeFileAtomic(filePath, JSON.stringify(entry));
          }
          remainingSummaries.push(this.toSummary(entry));
        } else {
          remainingSummaries.push(entry);
        }
      }

      const sorted = remainingSummaries.sort((a, b) => b.updatedAt - a.updatedAt);
      await this.writeFileAtomic(this.storageFilePath, JSON.stringify(sorted));
      await this.deleteSessionFile(id);
      return sorted;
    });
  }

  public clearAll(): Promise<ChatSessionSummary[]> {
    return this.enqueueWrite(async () => {
      await this.writeFileAtomic(this.storageFilePath, '[]');
      await this.clearSessionFiles();
      return [];
    });
  }

  private sessionsDir(): string {
    return path.join(path.dirname(this.storageFilePath), 'sessions');
  }

  private sessionFilePath(id: string): string | null {
    if (!id || id === '.' || id === '..' || /[/\\\0]/.test(id)) {
      return null;
    }
    const dir = this.sessionsDir();
    const resolvedDir = path.resolve(dir) + path.sep;
    const resolvedFile = path.resolve(dir, `${id}.json`);
    if (!resolvedFile.startsWith(resolvedDir)) {
      return null;
    }
    return path.join(dir, `${id}.json`);
  }

  private async readIndexEntries(): Promise<Array<ChatSession | ChatSessionSummary>> {
    let raw: string;
    try {
      raw = await fs.readFile(this.storageFilePath, 'utf8');
    } catch (err) {
      if (isEnoentError(err)) {
        return [];
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      await this.backupCorruptIndex();
      return [];
    }

    if (!Array.isArray(parsed)) {
      await this.backupCorruptIndex();
      return [];
    }

    const byId = new Map<string, ChatSession | ChatSessionSummary>();
    for (const item of parsed) {
      if (isValidSession(item) || isValidSummary(item)) {
        byId.set(item.id, item);
      }
    }
    return [...byId.values()];
  }

  private async backupCorruptIndex(): Promise<void> {
    const backupPath = `${this.storageFilePath}.corrupt.${Date.now()}.bak`;
    try {
      await fs.rename(this.storageFilePath, backupPath);
    } catch (err) {
      if (!isEnoentError(err)) {
        throw err;
      }
    }
  }

  private async readSessionFile(id: string): Promise<ChatSession | undefined> {
    const filePath = this.sessionFilePath(id);
    if (!filePath) {
      return undefined;
    }
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      return isValidSession(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private async deleteSessionFile(id: string): Promise<void> {
    const filePath = this.sessionFilePath(id);
    if (!filePath) {
      return;
    }
    try {
      await fs.unlink(filePath);
    } catch (err) {
      if (!isEnoentError(err)) {
        throw err;
      }
    }
  }

  private async clearSessionFiles(): Promise<void> {
    const dir = this.sessionsDir();
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch (err) {
      if (isEnoentError(err)) {
        return;
      }
      throw err;
    }

    for (const name of entries) {
      if (!name.endsWith('.json')) {
        continue;
      }
      await fs.rm(path.join(dir, name), { force: true });
    }
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  private async writeFileAtomic(filePath: string, content: string): Promise<void> {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmpPath, content, 'utf8');
    await fs.rename(tmpPath, filePath);
  }
}
