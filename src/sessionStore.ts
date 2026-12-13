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
    try {
      const raw = await fs.readFile(this.storageFilePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed
        .filter(isValidSession)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [];
    }
  }

  public async listSummaries(): Promise<ChatSessionSummary[]> {
    const all = await this.loadAll();
    return all.map((s) => this.toSummary(s));
  }

  public async getSession(id: string): Promise<ChatSession | undefined> {
    const all = await this.loadAll();
    return all.find((s) => s.id === id);
  }

  public upsertSession(session: ChatSession): Promise<ChatSessionSummary[]> {
    return this.enqueueWrite(async () => {
      const existing = await this.loadAll();
      const filtered = existing.filter((item) => item.id !== session.id);
      const next = [session, ...filtered]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, Math.max(1, this.maxSessions));
      await this.writeAllAtomic(next);
      return next.map((s) => this.toSummary(s));
    });
  }

  public deleteSession(id: string): Promise<ChatSessionSummary[]> {
    return this.enqueueWrite(async () => {
      const existing = await this.loadAll();
      const next = existing.filter((item) => item.id !== id);
      await this.writeAllAtomic(next);
      return next.map((s) => this.toSummary(s));
    });
  }

  public clearAll(): Promise<ChatSessionSummary[]> {
    return this.enqueueWrite(async () => {
      await this.writeAllAtomic([]);
      return [];
    });
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  private async writeAllAtomic(sessions: ChatSession[]): Promise<void> {
    const dir = path.dirname(this.storageFilePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${this.storageFilePath}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(sessions, null, 2), 'utf8');
    await fs.rename(tmpPath, this.storageFilePath);
  }
}
