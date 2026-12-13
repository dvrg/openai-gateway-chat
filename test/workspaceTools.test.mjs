import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

let bundleDir;
let DiffPreviewProvider;
let prepareToolExecution;
let createFileFromCodeInteractive;

const state = {
  roots: [],
  statOverride: null,
  inputBoxResult: undefined,
  warningResult: undefined,
  infoMessages: [],
  errorMessages: [],
  diagnostics: [],
  diffCommands: []
};

class MockEventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (listener) => {
      this.listeners.push(listener);
      return {
        dispose: () => {
          this.listeners = this.listeners.filter((l) => l !== listener);
        }
      };
    };
  }
  fire(data) {
    for (const l of this.listeners) {
      l(data);
    }
  }
}

function makeUri(fsPath, scheme = 'file') {
  const str = scheme === 'file' ? `file://${fsPath}` : fsPath;
  return {
    fsPath,
    path: fsPath,
    scheme,
    toString: () => str
  };
}

const vscodeMock = {
  Uri: {
    file: (fsPath) => makeUri(fsPath, 'file'),
    parse: (raw) => {
      const colonIdx = raw.indexOf(':');
      const scheme = colonIdx >= 0 ? raw.slice(0, colonIdx) : 'file';
      return {
        fsPath: raw,
        path: raw,
        scheme,
        toString: () => raw
      };
    }
  },
  EventEmitter: MockEventEmitter,
  DiagnosticSeverity: {
    0: 'Error',
    1: 'Warning',
    2: 'Information',
    3: 'Hint',
    Error: 0,
    Warning: 1,
    Information: 2,
    Hint: 3
  },
  env: {
    appName: 'Test IDE'
  },
  workspace: {
    get workspaceFolders() {
      return state.roots.map((r) => ({ uri: makeUri(r) }));
    },
    fs: {
      async stat(uri) {
        if (state.statOverride) {
          const overridden = await state.statOverride(uri);
          if (overridden) {
            return overridden;
          }
        }
        const st = await fs.stat(uri.fsPath);
        return { size: st.size, type: st.isDirectory() ? 2 : 1 };
      },
      async readFile(uri) {
        return fs.readFile(uri.fsPath);
      },
      async writeFile(uri, content) {
        await fs.writeFile(uri.fsPath, content);
      },
      async createDirectory(uri) {
        await fs.mkdir(uri.fsPath, { recursive: true });
      },
      async delete(uri) {
        await fs.rm(uri.fsPath, { recursive: false });
      }
    },
    async openTextDocument(uri) {
      return { uri };
    },
    asRelativePath(uri) {
      const target = typeof uri === 'string' ? uri : uri.fsPath;
      for (const root of state.roots) {
        const rel = path.relative(root, target);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          return rel;
        }
      }
      return target;
    },
    async findFiles() {
      return [];
    }
  },
  window: {
    async showTextDocument() {},
    async showInputBox() {
      return state.inputBoxResult;
    },
    async showWarningMessage() {
      return state.warningResult;
    },
    showInformationMessage(msg) {
      state.infoMessages.push(msg);
    },
    showErrorMessage(msg) {
      state.errorMessages.push(msg);
    },
    async showSaveDialog() {
      return undefined;
    }
  },
  commands: {
    async executeCommand(cmd, ...args) {
      state.diffCommands.push({ cmd, args });
    }
  },
  languages: {
    getDiagnostics(uri) {
      if (uri) {
        return state.diagnostics
          .filter(([u]) => u.fsPath === uri.fsPath)
          .flatMap(([, list]) => list);
      }
      return state.diagnostics;
    }
  }
};

const originalLoad = Module._load;

test.before(async () => {
  bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-tools-test-'));
  const outfile = path.join(bundleDir, 'workspaceTools.cjs');
  await esbuild.build({
    entryPoints: ['src/workspaceTools.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
    outfile
  });

  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') {
      return vscodeMock;
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const mod = require(outfile);
  DiffPreviewProvider = mod.DiffPreviewProvider;
  prepareToolExecution = mod.prepareToolExecution;
  createFileFromCodeInteractive = mod.createFileFromCodeInteractive;
});

test.after(async () => {
  Module._load = originalLoad;
  if (bundleDir) {
    await fs.rm(bundleDir, { recursive: true, force: true });
  }
});

test.beforeEach(() => {
  state.roots = [];
  state.statOverride = null;
  state.inputBoxResult = undefined;
  state.warningResult = undefined;
  state.infoMessages = [];
  state.errorMessages = [];
  state.diagnostics = [];
  state.diffCommands = [];
});

async function withTempWorkspace(fn) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-tools-case-'));
  const ws = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  state.roots = [ws];
  try {
    await fn({ base, ws, outside });
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

test('Issue #1: all workspace tools and createFileFromCodeInteractive block symlink escapes', async () => {
  await withTempWorkspace(async ({ ws, outside }) => {
    const provider = new DiffPreviewProvider();
    const secretFile = path.join(outside, 'secret.txt');
    await fs.writeFile(secretFile, 'top-secret');

    const linkFile = path.join(ws, 'escape-file.txt');
    await fs.symlink(secretFile, linkFile);

    const linkDir = path.join(ws, 'escape-dir');
    await fs.symlink(outside, linkDir);

    // read_file
    await assert.rejects(
      () => prepareToolExecution('read_file', { path: 'escape-file.txt' }, provider, true),
      /outside the open workspace folder/
    );

    // write_file (new nested file inside symlinked outside dir)
    await assert.rejects(
      () =>
        prepareToolExecution(
          'write_file',
          { path: 'escape-dir/nested/pwn.txt', content: 'x' },
          provider,
          true
        ),
      /outside the open workspace folder/
    );

    // edit_file
    await assert.rejects(
      () =>
        prepareToolExecution(
          'edit_file',
          { path: 'escape-file.txt', old_text: 'top', new_text: 'bot' },
          provider,
          true
        ),
      /outside the open workspace folder/
    );

    // delete_file
    await assert.rejects(
      () => prepareToolExecution('delete_file', { path: 'escape-file.txt' }, provider, true),
      /outside the open workspace folder/
    );

    // get_diagnostics
    await assert.rejects(
      () => prepareToolExecution('get_diagnostics', { path: 'escape-file.txt' }, provider, true),
      /outside the open workspace folder/
    );

    // run_command cwd
    await assert.rejects(
      () =>
        prepareToolExecution(
          'run_command',
          { command: 'pwd', cwd: 'escape-dir' },
          provider,
          true
        ),
      /outside the open workspace folder/
    );

    // createFileFromCodeInteractive
    state.inputBoxResult = 'escape-dir/interactive-pwn.txt';
    await createFileFromCodeInteractive('console.log(1);', 'ts');
    assert.equal(state.errorMessages.length, 1);
    assert.match(state.errorMessages[0], /outside the open workspace folder/);
    await assert.rejects(() => fs.stat(path.join(outside, 'interactive-pwn.txt')));
  });
});

test('Issue #5: edit_file handles concurrent non-conflicting edits and throws clear conflict errors', async () => {
  await withTempWorkspace(async ({ ws }) => {
    const provider = new DiffPreviewProvider();
    const filePath = path.join(ws, 'app.ts');
    await fs.writeFile(filePath, 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8');

    // Concurrent non-conflicting edit on line 1 while editing line 3
    const prepared = await prepareToolExecution(
      'edit_file',
      {
        path: 'app.ts',
        old_text: 'const c = 3;',
        new_text: 'const c = 30;'
      },
      provider,
      true
    );

    await fs.writeFile(filePath, 'const a = 100;\nconst b = 2;\nconst c = 3;\n', 'utf8');

    const res = await prepared.run();
    assert.equal(res.output.ok, true);
    assert.equal(res.output.replacements, 1);
    const after = await fs.readFile(filePath, 'utf8');
    assert.equal(after, 'const a = 100;\nconst b = 2;\nconst c = 30;\n');

    // Concurrent conflicting edit that removes old_text
    const conflictPrepared = await prepareToolExecution(
      'edit_file',
      {
        path: 'app.ts',
        old_text: 'const b = 2;',
        new_text: 'const b = 20;'
      },
      provider,
      true
    );
    await fs.writeFile(filePath, 'const a = 100;\nconst b = 999;\nconst c = 30;\n', 'utf8');

    await assert.rejects(
      () => conflictPrepared.run(),
      /Edit conflict in app\.ts: file changed on disk since edit was prepared/
    );
    // File was not clobbered by stale prepared output
    assert.equal(
      await fs.readFile(filePath, 'utf8'),
      'const a = 100;\nconst b = 999;\nconst c = 30;\n'
    );
  });
});

test('Issue #6: run_command rejects pre-aborted signal before spawning', async () => {
  await withTempWorkspace(async ({ ws }) => {
    const provider = new DiffPreviewProvider();
    const marker = path.join(ws, 'spawned.txt');
    const cmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`
    )}`;

    const prepared = await prepareToolExecution('run_command', { command: cmd }, provider, true);
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(() => prepared.run(controller.signal), /aborted/i);
    await new Promise((r) => setTimeout(r, 80));
    await assert.rejects(() => fs.stat(marker));
  });
});

test('Issue #6: run_command kills entire process tree on timeout and handles multi-byte UTF-8 chunks', async () => {
  await withTempWorkspace(async ({ ws }) => {
    const provider = new DiffPreviewProvider();

    // Multi-byte UTF-8 split mid-codepoint across stdout chunks
    const splitScript = [
      "const b = Buffer.from('hello 🚀 world', 'utf8');",
      'process.stdout.write(b.subarray(0, 7));',
      'setTimeout(() => process.stdout.write(b.subarray(7)), 25);'
    ].join(' ');
    const utf8Prepared = await prepareToolExecution(
      'run_command',
      { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(splitScript)}` },
      provider,
      true,
      5
    );
    const utf8Res = await utf8Prepared.run();
    assert.equal(utf8Res.output.ok, true);
    assert.equal(utf8Res.output.stdout, 'hello 🚀 world');

    // Process tree kill on timeout
    const childPidFile = path.join(ws, 'grandchild.pid');
    const treeScript = [
      "const { spawn } = require('child_process');",
      "const fs = require('fs');",
      `const c = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
      `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(c.pid));`,
      'setInterval(() => {}, 1000);'
    ].join(' ');
    const treePrepared = await prepareToolExecution(
      'run_command',
      { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(treeScript)}` },
      provider,
      true,
      0.25
    );
    const treeRes = await treePrepared.run();
    assert.equal(treeRes.output.ok, false);
    assert.equal(treeRes.output.timed_out, true);

    const grandchildPid = Number(await fs.readFile(childPidFile, 'utf8'));
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    // Wait briefly for OS process cleanup and verify grandchild is no longer alive
    await new Promise((r) => setTimeout(r, 80));
    assert.throws(() => process.kill(grandchildPid, 0), /ESRCH/);
  });
});

test('Issue #6: run_command escalates to SIGKILL and resolves promptly even with orphaned FD', async () => {
  await withTempWorkspace(async ({ ws }) => {
    const provider = new DiffPreviewProvider();
    const orphanPidFile = path.join(ws, 'orphan.pid');
    const stubbornScript = [
      "const { spawn } = require('child_process');",
      "const fs = require('fs');",
      "process.on('SIGTERM', () => {});",
      `const o = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'inherit' });`,
      `fs.writeFileSync(${JSON.stringify(orphanPidFile)}, String(o.pid));`,
      'o.unref();',
      'setInterval(() => {}, 1000);'
    ].join(' ');

    const prepared = await prepareToolExecution(
      'run_command',
      { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(stubbornScript)}` },
      provider,
      true,
      0.2
    );

    const started = Date.now();
    try {
      const res = await prepared.run();
      const elapsedMs = Date.now() - started;
      assert.equal(res.output.ok, false);
      assert.equal(res.output.timed_out, true);
      assert.ok(elapsedMs < 2500, `Expected prompt settlement, took ${elapsedMs}ms`);
    } finally {
      try {
        const orphanPid = Number(await fs.readFile(orphanPidFile, 'utf8'));
        if (Number.isInteger(orphanPid) && orphanPid > 0) {
          process.kill(orphanPid, 'SIGKILL');
        }
      } catch {
        // Already exited or not created
      }
    }
  });
});

test('Issue #6: run_command aborts cleanly via AbortSignal while running', async () => {
  await withTempWorkspace(async () => {
    const provider = new DiffPreviewProvider();
    const prepared = await prepareToolExecution(
      'run_command',
      { command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"` },
      provider,
      true,
      10
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);

    const started = Date.now();
    const res = await prepared.run(controller.signal);
    const elapsedMs = Date.now() - started;
    assert.equal(res.output.ok, false);
    assert.equal(res.output.aborted, true);
    assert.ok(elapsedMs < 2000, `Expected prompt abort settlement, took ${elapsedMs}ms`);
  });
});

test('Issue #14: read_file guards line ranges, >5MB size, and NUL-byte binary files', async () => {
  await withTempWorkspace(async ({ ws }) => {
    const provider = new DiffPreviewProvider();
    await fs.writeFile(path.join(ws, 'sample.txt'), 'line1\nline2\nline3', 'utf8');
    await fs.writeFile(
      path.join(ws, 'binary.bin'),
      Buffer.from([0x48, 0x65, 0x6c, 0x00, 0x6f])
    );

    // start_line > end_line
    await assert.rejects(
      () =>
        prepareToolExecution(
          'read_file',
          { path: 'sample.txt', start_line: 4, end_line: 2 },
          provider,
          true
        ),
      /start_line \(4\) cannot be greater than end_line \(2\)/
    );

    // start_line > lines.length returns empty content with 0 lines
    const pastEnd = await prepareToolExecution(
      'read_file',
      { path: 'sample.txt', start_line: 10 },
      provider,
      true
    );
    const pastEndRes = await pastEnd.run();
    assert.equal(pastEndRes.output.ok, true);
    assert.equal(pastEndRes.output.content, '');
    assert.equal(pastEndRes.output.total_lines, 3);
    assert.equal(pastEndRes.resultPreview, 'sample.txt (0 lines)');

    // Binary file containing NUL bytes rejected
    const binPrepared = await prepareToolExecution(
      'read_file',
      { path: 'binary.bin' },
      provider,
      true
    );
    await assert.rejects(() => binPrepared.run(), /binary file/i);

    // File > 5 MB rejected
    state.statOverride = async (uri) => {
      if (uri.fsPath.endsWith('sample.txt')) {
        return { size: 5 * 1024 * 1024 + 1, type: 1 };
      }
      return null;
    };
    const bigPrepared = await prepareToolExecution(
      'read_file',
      { path: 'sample.txt' },
      provider,
      true
    );
    await assert.rejects(() => bigPrepared.run(), /too large/i);
  });
});

test('Issue #14: DiffPreviewProvider caps stored entries at 50 with FIFO eviction', () => {
  const provider = new DiffPreviewProvider();
  const uris = [];
  for (let i = 0; i < 55; i += 1) {
    uris.push(provider.registerContent(`file-${i}.ts`, `content-${i}`));
  }

  // First 5 entries evicted
  for (let i = 0; i < 5; i += 1) {
    assert.equal(provider.provideTextDocumentContent(uris[i]), '');
  }
  // Last 50 entries retained
  for (let i = 5; i < 55; i += 1) {
    assert.equal(provider.provideTextDocumentContent(uris[i]), `content-${i}`);
  }
});
