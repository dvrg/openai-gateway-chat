import test from 'node:test';
import assert from 'node:assert/strict';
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
