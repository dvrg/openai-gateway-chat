import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyTextEdit,
  detectLanguageFromPath,
  guessFilenameFromLanguage,
  normalizeCommandTimeoutSeconds,
  normalizeMaxAgentSteps,
  normalizeMaxParallelSubagents,
  normalizeSubagentMaxSteps,
  resolvePathInsideRoots,
  resolveRealPathInsideRoots,
  truncatePreviewCode
} from '../dist/workspaceHelpers.mjs';

test('resolvePathInsideRoots handles valid relative paths and nested new files', () => {
  const root = path.resolve('/tmp/sample-workspace');
  const res = resolvePathInsideRoots('src/new/helper.ts', [root]);
  assert.equal(res.absPath, path.join(root, 'src', 'new', 'helper.ts'));
  assert.equal(res.relPath, path.join('src', 'new', 'helper.ts'));
  assert.equal(res.rootPath, root);

  const absRes = resolvePathInsideRoots(path.join(root, 'README.md'), [root]);
  assert.equal(absRes.relPath, 'README.md');
});

test('resolvePathInsideRoots rejects traversal, external absolute paths, and empty roots', () => {
  const root = path.resolve('/tmp/sample-workspace');

  assert.throws(
    () => resolvePathInsideRoots('../outside.txt', [root]),
    /escapes the workspace root/
  );
  assert.throws(
    () => resolvePathInsideRoots('/etc/passwd', [root]),
    /outside the open workspace folder/
  );
  assert.throws(
    () => resolvePathInsideRoots('foo.ts', []),
    /No workspace folder is open/
  );
  assert.throws(
    () => resolvePathInsideRoots('   ', [root]),
    /cannot be empty/
  );
});

test('applyTextEdit handles unique edits, $& safety, errors, and replaceAll', () => {
  const original = 'const x = 1;\nconst y = 2;\n';

  const single = applyTextEdit(original, 'const y = 2;', 'const y = "$& $1";');
  assert.equal(single.replacements, 1);
  assert.equal(single.updated, 'const x = 1;\nconst y = "$& $1";\n');

  assert.throws(
    () => applyTextEdit(original, 'const z = 3;', 'const z = 4;'),
    /old_text was not found/
  );

  const dup = 'foo\nbar\nfoo\n';
  assert.throws(
    () => applyTextEdit(dup, 'foo', 'baz'),
    /matched 2 places/
  );

  const all = applyTextEdit(dup, 'foo', 'baz', true);
  assert.equal(all.replacements, 2);
  assert.equal(all.updated, 'baz\nbar\nbaz\n');
});

test('guessFilenameFromLanguage maps common languages and defaults to untitled.txt', () => {
  assert.equal(guessFilenameFromLanguage('ts'), 'snippet.ts');
  assert.equal(guessFilenameFromLanguage('TypeScript'), 'snippet.ts');
  assert.equal(guessFilenameFromLanguage('tsx'), 'Component.tsx');
  assert.equal(guessFilenameFromLanguage('py'), 'script.py');
  assert.equal(guessFilenameFromLanguage('unknown-lang'), 'untitled.txt');
  assert.equal(guessFilenameFromLanguage(), 'untitled.txt');
});

test('normalizeMaxAgentSteps and normalizeCommandTimeoutSeconds clamp and support 0 for unlimited', () => {
  assert.equal(normalizeMaxAgentSteps(0), 0);
  assert.equal(normalizeMaxAgentSteps(-5), 0);
  assert.equal(normalizeMaxAgentSteps(Number.NaN), 0);
  assert.equal(normalizeMaxAgentSteps(25.9), 25);
  assert.equal(normalizeMaxAgentSteps(9999), 500);

  assert.equal(normalizeCommandTimeoutSeconds(0), 0);
  assert.equal(normalizeCommandTimeoutSeconds(-10), 0);
  assert.equal(normalizeCommandTimeoutSeconds(Number.POSITIVE_INFINITY), 0);
  assert.equal(normalizeCommandTimeoutSeconds(120.7), 120);
  assert.equal(normalizeCommandTimeoutSeconds(99999), 3600);
});

test('normalizeMaxParallelSubagents and normalizeSubagentMaxSteps clamp and apply defaults', () => {
  assert.equal(normalizeMaxParallelSubagents(0), 3);
  assert.equal(normalizeMaxParallelSubagents(-2), 3);
  assert.equal(normalizeMaxParallelSubagents(Number.NaN), 3);
  assert.equal(normalizeMaxParallelSubagents(1.9), 1);
  assert.equal(normalizeMaxParallelSubagents(4), 4);
  assert.equal(normalizeMaxParallelSubagents(99), 8);

  assert.equal(normalizeSubagentMaxSteps(0), 12);
  assert.equal(normalizeSubagentMaxSteps(-3), 12);
  assert.equal(normalizeSubagentMaxSteps(Number.POSITIVE_INFINITY), 12);
  assert.equal(normalizeSubagentMaxSteps(1.8), 1);
  assert.equal(normalizeSubagentMaxSteps(15), 15);
  assert.equal(normalizeSubagentMaxSteps(999), 100);
});

test('detectLanguageFromPath and truncatePreviewCode map extensions and truncate on line boundaries', () => {
  assert.equal(detectLanguageFromPath('src/components/Icons.tsx'), 'tsx');
  assert.equal(detectLanguageFromPath('styles/main.css'), 'css');
  assert.equal(detectLanguageFromPath('README.md'), 'markdown');
  assert.equal(detectLanguageFromPath('Makefile'), 'text');

  const small = truncatePreviewCode('line1\nline2', 10, 500);
  assert.equal(small.text, 'line1\nline2');
  assert.equal(small.truncatedLines, 0);

  const byLines = truncatePreviewCode('a\nb\nc\nd', 2, 500);
  assert.equal(byLines.text, 'a\nb');
  assert.equal(byLines.truncatedLines, 2);

  const byChars = truncatePreviewCode('12345\n67890\nabcde', 10, 11);
  assert.equal(byChars.text, '12345\n67890');
  assert.equal(byChars.truncatedLines, 1);
});

test('resolvePathInsideRoots handles POSIX root / without double-slash bug', () => {
  if (process.platform === 'win32') {
    return;
  }
  const absRes = resolvePathInsideRoots('/etc/hosts', ['/']);
  assert.equal(absRes.absPath, '/etc/hosts');
  assert.equal(absRes.relPath, 'etc/hosts');
  assert.equal(absRes.rootPath, '/');

  const rootRes = resolvePathInsideRoots('/', ['/']);
  assert.equal(rootRes.absPath, '/');
  assert.equal(rootRes.relPath, '.');
  assert.equal(rootRes.rootPath, '/');

  const relRes = resolvePathInsideRoots('tmp/test.txt', ['/']);
  assert.equal(relRes.absPath, '/tmp/test.txt');
  assert.equal(relRes.relPath, 'tmp/test.txt');
  assert.equal(relRes.rootPath, '/');
});

test('resolvePathInsideRoots resolves multi-root relative paths and <rootBasename>/... prefixes', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-multi-root-'));
  const rootA = path.join(base, 'frontend');
  const rootB = path.join(base, 'backend');
  try {
    await fs.mkdir(path.join(rootA, 'src'), { recursive: true });
    await fs.mkdir(path.join(rootB, 'src'), { recursive: true });
    await fs.writeFile(path.join(rootA, 'shared.txt'), 'a');
    await fs.writeFile(path.join(rootB, 'shared.txt'), 'b');
    await fs.writeFile(path.join(rootB, 'server.ts'), 'export {};');

    // Exists only in rootB -> resolves to rootB
    const onlyB = resolvePathInsideRoots('server.ts', [rootA, rootB]);
    assert.equal(onlyB.rootPath, rootB);
    assert.equal(onlyB.absPath, path.join(rootB, 'server.ts'));
    assert.equal(onlyB.relPath, 'server.ts');

    // Exists in both -> prefers earlier rootA
    const both = resolvePathInsideRoots('shared.txt', [rootA, rootB]);
    assert.equal(both.rootPath, rootA);
    assert.equal(both.absPath, path.join(rootA, 'shared.txt'));

    // Explicit <rootBasename>/... matches rootB even for existing shared name or new files
    const prefixedExisting = resolvePathInsideRoots('backend/shared.txt', [rootA, rootB]);
    assert.equal(prefixedExisting.rootPath, rootB);
    assert.equal(prefixedExisting.absPath, path.join(rootB, 'shared.txt'));
    assert.equal(prefixedExisting.relPath, 'shared.txt');

    const prefixedNew = resolvePathInsideRoots('backend/routes/auth.ts', [rootA, rootB]);
    assert.equal(prefixedNew.rootPath, rootB);
    assert.equal(prefixedNew.absPath, path.join(rootB, 'routes', 'auth.ts'));
    assert.equal(prefixedNew.relPath, path.join('routes', 'auth.ts'));

    // Bare root basename resolves to that root's '.'
    const bareRootB = resolvePathInsideRoots('backend', [rootA, rootB]);
    assert.equal(bareRootB.rootPath, rootB);
    assert.equal(bareRootB.absPath, rootB);
    assert.equal(bareRootB.relPath, '.');

    // Traversal inside <rootBasename>/... is still rejected
    assert.throws(
      () => resolvePathInsideRoots('backend/../../outside.txt', [rootA, rootB]),
      /escapes the workspace root/
    );

    // Non-existent relative path with no matching basename falls back to roots[0]
    const fallback = resolvePathInsideRoots('new-in-primary.ts', [rootA, rootB]);
    assert.equal(fallback.rootPath, rootA);
    assert.equal(fallback.absPath, path.join(rootA, 'new-in-primary.ts'));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('resolveRealPathInsideRoots blocks symlink escapes and allows valid internal symlinks & new files', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-realpath-'));
  const ws = path.join(base, 'workspace');
  const ws2 = path.join(base, 'workspace-two');
  const outside = path.join(base, 'outside');
  try {
    await fs.mkdir(path.join(ws, 'sub'), { recursive: true });
    await fs.mkdir(ws2, { recursive: true });
    await fs.mkdir(outside, { recursive: true });

    await fs.writeFile(path.join(ws, 'sub', 'real.txt'), 'ok');
    await fs.writeFile(path.join(ws2, 'two.txt'), 'ok2');
    await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');

    // Valid internal symlink
    await fs.symlink(path.join(ws, 'sub', 'real.txt'), path.join(ws, 'internal-link.txt'));
    const internalOk = await resolveRealPathInsideRoots('internal-link.txt', [ws]);
    assert.equal(internalOk.absPath, path.join(ws, 'internal-link.txt'));

    // Valid new nested file inside existing directory
    const newNested = await resolveRealPathInsideRoots('newdir/deep/file.ts', [ws]);
    assert.equal(newNested.absPath, path.join(ws, 'newdir', 'deep', 'file.ts'));

    // Symlink file pointing outside workspace
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(ws, 'leak.txt'));
    await assert.rejects(
      () => resolveRealPathInsideRoots('leak.txt', [ws]),
      /outside the open workspace folder/
    );

    // Symlink directory pointing outside workspace for a non-existent new file
    await fs.symlink(outside, path.join(ws, 'outside-dir'));
    await assert.rejects(
      () => resolveRealPathInsideRoots('outside-dir/new-sub/evil.txt', [ws]),
      /outside the open workspace folder/
    );

    // Dangling symlink pointing outside workspace
    await fs.symlink(path.join(outside, 'does-not-exist.txt'), path.join(ws, 'dangling-file'));
    await assert.rejects(
      () => resolveRealPathInsideRoots('dangling-file', [ws]),
      /outside the open workspace folder/
    );

    await fs.symlink(path.join(outside, 'missing-dir'), path.join(ws, 'dangling-dir'));
    await assert.rejects(
      () => resolveRealPathInsideRoots('dangling-dir/child.txt', [ws]),
      /outside the open workspace folder/
    );

    // Symlink loop
    await fs.symlink(path.join(ws, 'loop-b'), path.join(ws, 'loop-a'));
    await fs.symlink(path.join(ws, 'loop-a'), path.join(ws, 'loop-b'));
    await assert.rejects(
      () => resolveRealPathInsideRoots('loop-a', [ws]),
      /symbolic links/
    );

    // Symlink from root1 to root2 stays inside canonical workspace roots
    await fs.symlink(path.join(ws2, 'two.txt'), path.join(ws, 'cross-root-link.txt'));
    const crossRoot = await resolveRealPathInsideRoots('cross-root-link.txt', [ws, ws2]);
    assert.equal(crossRoot.absPath, path.join(ws, 'cross-root-link.txt'));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
