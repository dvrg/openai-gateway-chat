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

    // Recover gracefully from malformed JSON and create a .corrupt.*.bak backup
    await fs.writeFile(filePath, '{corrupted json', 'utf8');
    assert.deepEqual(await freshStore.listSummaries(), []);

    const nestedDir = path.dirname(filePath);
    const filesAfterCorrupt = await fs.readdir(nestedDir);
    const backupFiles = filesAfterCorrupt.filter((f) =>
      /^chat-history\.json\.corrupt\.\d+\.bak$/.test(f)
    );
    assert.equal(backupFiles.length, 1);
    assert.equal(
      await fs.readFile(path.join(nestedDir, backupFiles[0]), 'utf8'),
      '{corrupted json'
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('SessionStore stores compact index + per-session files, cleans up on eviction/delete/clear, and backs up non-array JSON', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-history-split-'));
  const nestedDir = path.join(tempDir, 'store');
  const filePath = path.join(nestedDir, 'chat-history.json');
  const sessionsDir = path.join(nestedDir, 'sessions');

  try {
    const store = new SessionStore(filePath, 2);

    // ENOENT should not create any backup file
    assert.deepEqual(await store.loadAll(), []);
    await assert.rejects(fs.stat(nestedDir), { code: 'ENOENT' });

    await store.upsertSession({
      id: 's1',
      title: 'Chat 1',
      model: 'gpt-4o',
      createdAt: 100,
      updatedAt: 100,
      uiMessages: [{ role: 'user', displayText: 'one' }],
      apiMessages: [{ role: 'user', content: 'one' }]
    });
    await store.upsertSession({
      id: 's2',
      title: 'Chat 2',
      model: 'gpt-4o',
      createdAt: 200,
      updatedAt: 200,
      uiMessages: [{ role: 'user', displayText: 'two' }],
      apiMessages: [{ role: 'user', content: 'two' }]
    });

    // Index is compact JSON without full message arrays
    const rawIndex = await fs.readFile(filePath, 'utf8');
    assert.equal(rawIndex.includes('\n'), false);
    const parsedIndex = JSON.parse(rawIndex);
    assert.equal(parsedIndex.length, 2);
    assert.equal('uiMessages' in parsedIndex[0], false);
    assert.equal('apiMessages' in parsedIndex[0], false);
    assert.equal(parsedIndex[0].messageCount, 1);

    // Individual session payloads exist under sessions/<id>.json
    const s1Payload = JSON.parse(await fs.readFile(path.join(sessionsDir, 's1.json'), 'utf8'));
    assert.equal(s1Payload.uiMessages[0].displayText, 'one');
    await fs.stat(path.join(sessionsDir, 's2.json'));

    // Evicting s1 deletes sessions/s1.json
    await store.upsertSession({
      id: 's3',
      title: 'Chat 3',
      model: 'gpt-4o',
      createdAt: 300,
      updatedAt: 300,
      uiMessages: [{ role: 'user', displayText: 'three' }],
      apiMessages: [{ role: 'user', content: 'three' }]
    });
    await assert.rejects(fs.stat(path.join(sessionsDir, 's1.json')), { code: 'ENOENT' });
    await fs.stat(path.join(sessionsDir, 's2.json'));
    await fs.stat(path.join(sessionsDir, 's3.json'));

    // deleteSession removes sessions/s2.json
    await store.deleteSession('s2');
    await assert.rejects(fs.stat(path.join(sessionsDir, 's2.json')), { code: 'ENOENT' });
    await fs.stat(path.join(sessionsDir, 's3.json'));

    // clearAll removes remaining per-session files
    await store.clearAll();
    await assert.rejects(fs.stat(path.join(sessionsDir, 's3.json')), { code: 'ENOENT' });
    assert.deepEqual(await fs.readdir(sessionsDir), []);

    // Non-array JSON on disk is backed up before returning []
    await fs.writeFile(filePath, '{"not":"an-array"}', 'utf8');
    assert.deepEqual(await store.loadAll(), []);
    const entriesAfterNonArray = await fs.readdir(nestedDir);
    const nonArrayBak = entriesAfterNonArray.filter((f) =>
      /^chat-history\.json\.corrupt\.\d+\.bak$/.test(f)
    );
    assert.equal(nonArrayBak.length, 1);
    assert.equal(
      await fs.readFile(path.join(nestedDir, nonArrayBak[0]), 'utf8'),
      '{"not":"an-array"}'
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('SessionStore transparently reads and migrates legacy monolithic chat-history.json arrays', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-history-legacy-'));
  const filePath = path.join(tempDir, 'chat-history.json');
  const sessionsDir = path.join(tempDir, 'sessions');

  const legacySessions = [
    {
      id: 'legacy-1',
      title: 'Legacy One',
      model: 'gpt-4o',
      createdAt: 100,
      updatedAt: 100,
      uiMessages: [{ role: 'user', displayText: 'legacy one' }],
      apiMessages: [{ role: 'user', content: 'legacy one' }]
    },
    {
      id: 'legacy-2',
      title: 'Legacy Two',
      model: 'claude',
      createdAt: 200,
      updatedAt: 200,
      uiMessages: [{ role: 'user', displayText: 'legacy two' }],
      apiMessages: [{ role: 'user', content: 'legacy two' }]
    }
  ];

  try {
    await fs.writeFile(filePath, JSON.stringify(legacySessions, null, 2), 'utf8');
    const store = new SessionStore(filePath, 10);

    // Transparent reads before migration
    const summaries = await store.listSummaries();
    assert.deepEqual(
      summaries.map((s) => s.id),
      ['legacy-2', 'legacy-1']
    );
    const loaded1 = await store.getSession('legacy-1');
    assert.equal(loaded1?.uiMessages[0].displayText, 'legacy one');
    const allBefore = await store.loadAll();
    assert.equal(allBefore.length, 2);

    // Writing a new session migrates surviving legacy sessions to per-session files
    await store.upsertSession({
      id: 'new-3',
      title: 'New Three',
      model: 'gpt-4o',
      createdAt: 300,
      updatedAt: 300,
      uiMessages: [{ role: 'user', displayText: 'new three' }],
      apiMessages: [{ role: 'user', content: 'new three' }]
    });

    const migratedLegacy1 = JSON.parse(
      await fs.readFile(path.join(sessionsDir, 'legacy-1.json'), 'utf8')
    );
    assert.equal(migratedLegacy1.title, 'Legacy One');
    const migratedLegacy2 = JSON.parse(
      await fs.readFile(path.join(sessionsDir, 'legacy-2.json'), 'utf8')
    );
    assert.equal(migratedLegacy2.title, 'Legacy Two');

    const indexAfter = JSON.parse(await fs.readFile(filePath, 'utf8'));
    assert.deepEqual(
      indexAfter.map((s) => s.id),
      ['new-3', 'legacy-2', 'legacy-1']
    );
    assert.equal('uiMessages' in indexAfter[1], false);

    // Deleting one migrated session keeps the others intact
    await store.deleteSession('legacy-2');
    await assert.rejects(fs.stat(path.join(sessionsDir, 'legacy-2.json')), { code: 'ENOENT' });
    const allAfterDelete = await store.loadAll();
    assert.deepEqual(
      allAfterDelete.map((s) => s.id),
      ['new-3', 'legacy-1']
    );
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
