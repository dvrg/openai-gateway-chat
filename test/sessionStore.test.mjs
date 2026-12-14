import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deriveSessionTitle, SessionStore } from '../dist/sessionStore.mjs';

test('deriveSessionTitle trims, collapses whitespace, truncates at 64 chars, and falls back', () => {
  assert.equal(deriveSessionTitle('   '), 'Untitled chat');
  assert.equal(
    deriveSessionTitle('  Build   a   login\n\nform   component  '),
    'Build a login form component'
  );

  const longPrompt = 'a'.repeat(80);
  const title = deriveSessionTitle(longPrompt);
  assert.equal(title, `${'a'.repeat(64)}…`);
});

test('SessionStore persists, orders, updates, evicts, deletes, clears, and recovers from corrupt JSON', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-history-'));
  const filePath = path.join(tempDir, 'nested', 'chat-history.json');

  try {
    const store = new SessionStore(filePath, 2);
    assert.deepEqual(await store.listSummaries(), []);

    await store.upsertSession({
      id: 's1',
      title: 'First chat',
      model: 'gpt-4o',
      workspaceName: 'proj-a',
      createdAt: 100,
      updatedAt: 100,
      uiMessages: [{ role: 'user', displayText: 'hi' }],
      apiMessages: [{ role: 'user', content: 'hi' }]
    });

    await store.upsertSession({
      id: 's2',
      title: 'Second chat',
      model: 'gemini-2.5-pro',
      workspaceName: 'proj-b',
      createdAt: 200,
      updatedAt: 200,
      uiMessages: [
        { role: 'user', displayText: 'hello' },
        { role: 'assistant', displayText: 'world' }
      ],
      apiMessages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'world' }
      ]
    });

    // Fresh SessionStore instance reads persisted state in descending updatedAt order
    const freshStore = new SessionStore(filePath, 2);
    const summaries1 = await freshStore.listSummaries();
    assert.equal(summaries1.length, 2);
    assert.equal(summaries1[0].id, 's2');
    assert.equal(summaries1[0].messageCount, 2);
    assert.equal(summaries1[1].id, 's1');

    // Updating s1 moves it to the top without duplicating
    await freshStore.upsertSession({
      id: 's1',
      title: 'First chat updated',
      model: 'gpt-4o',
      workspaceName: 'proj-a',
      createdAt: 100,
      updatedAt: 300,
      uiMessages: [
        { role: 'user', displayText: 'hi' },
        { role: 'assistant', displayText: 'there' }
      ],
      apiMessages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'there' }
      ]
    });

    const loadedS1 = await freshStore.getSession('s1');
    assert.equal(loadedS1?.title, 'First chat updated');

    // Adding s3 with maxSessions=2 evicts oldest (s2)
    const afterEvict = await freshStore.upsertSession({
      id: 's3',
      title: 'Third chat',
      model: 'claude',
      createdAt: 400,
      updatedAt: 400,
      uiMessages: [{ role: 'user', displayText: 'new' }],
      apiMessages: [{ role: 'user', content: 'new' }]
    });
    assert.deepEqual(
      afterEvict.map((s) => s.id),
      ['s3', 's1']
    );

    const afterDelete = await freshStore.deleteSession('s3');
    assert.deepEqual(
      afterDelete.map((s) => s.id),
      ['s1']
    );

    const afterClear = await freshStore.clearAll();
    assert.deepEqual(afterClear, []);

    // Recover gracefully from malformed JSON
    await fs.writeFile(filePath, '{corrupted json', 'utf8');
    assert.deepEqual(await freshStore.listSummaries(), []);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('SessionStore round-trips toolCalls with nested subagent state', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-subagent-'));
  const filePath = path.join(tempDir, 'chat-history.json');

  try {
    const store = new SessionStore(filePath, 10);
    await store.upsertSession({
      id: 'sub-1',
      title: 'Parallel review',
      model: 'gpt-4o',
      createdAt: 1000,
      updatedAt: 1000,
      uiMessages: [
        { role: 'user', displayText: 'Review repo' },
        {
          role: 'assistant',
          model: 'gpt-4o',
          displayText: 'Summary',
          toolCalls: [
            {
              toolCallId: 'call_sub_1',
              name: 'run_subagent',
              summary: 'Security Auditor',
              argsPreview: '{"role":"Security Auditor"}',
              status: 'done',
              resultPreview: '2 steps, 1 tool',
              subagent: {
                role: 'Security Auditor',
                mode: 'read-only',
                model: 'gpt-4o',
                skill: 'security-audit',
                prompt: 'Inspect auth',
                currentStep: 2,
                maxSteps: 12,
                limitReached: false,
                summaryText: 'No critical issues found.',
                toolCalls: [
                  {
                    toolCallId: 'call_sub_1::c1',
                    name: 'read_file',
                    summary: 'Read src/auth.ts',
                    argsPreview: '{"path":"src/auth.ts"}',
                    status: 'done',
                    resultPreview: 'src/auth.ts (40 lines)'
                  }
                ]
              }
            }
          ]
        }
      ],
      apiMessages: [
        { role: 'user', content: 'Review repo' },
        { role: 'assistant', content: 'Summary' }
      ]
    });

    const rawPersisted = await fs.readFile(filePath, 'utf8');
    assert.equal(rawPersisted.includes('\n'), false);

    const freshStore = new SessionStore(filePath, 10);
    const loaded = await freshStore.getSession('sub-1');
    assert.ok(loaded);
    const sub = loaded.uiMessages[1].toolCalls?.[0].subagent;
    assert.equal(sub?.role, 'Security Auditor');
    assert.equal(sub?.mode, 'read-only');
    assert.equal(sub?.skill, 'security-audit');
    assert.equal(sub?.toolCalls.length, 1);
    assert.equal(sub?.toolCalls[0].toolCallId, 'call_sub_1::c1');
    assert.equal(sub?.summaryText, 'No critical issues found.');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
