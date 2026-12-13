import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  discoverSkills,
  expandHome,
  loadSkillContent,
  parseSkillFrontmatter
} from '../dist/skillLoader.mjs';

test('parseSkillFrontmatter handles quoted values, multi-line | and >, and fallbacks', () => {
  const blockPipe = `---
name: "modern-web-guidance"
description: |
  Search tool for modern web development best practices.
  Trigger for HTML/CSS and clientside JS.
---

# Body Heading

First body line.`;

  const parsedPipe = parseSkillFrontmatter(blockPipe, 'fallback');
  assert.equal(parsedPipe.name, 'modern-web-guidance');
  assert.equal(
    parsedPipe.description,
    'Search tool for modern web development best practices.\nTrigger for HTML/CSS and clientside JS.'
  );
  assert.match(parsedPipe.body, /^# Body Heading/);

  const blockFolded = `---
name: 'folded-skill'
description: >
  Line one
  line two.
---
Body`;
  const parsedFolded = parseSkillFrontmatter(blockFolded, 'fallback');
  assert.equal(parsedFolded.name, 'folded-skill');
  assert.equal(parsedFolded.description, 'Line one line two.');

  const noFrontmatter = `# Custom Skill\n\nDo useful things cleanly.\n`;
  const fallback = parseSkillFrontmatter(noFrontmatter, 'custom-dir');
  assert.equal(fallback.name, 'custom-dir');
  assert.equal(fallback.description, 'Do useful things cleanly.');

  const trailingWhitespace = `---   \t\r\nname: ws-skill\r\ndescription: Works with spaces\r\n---  \t\r\n\r\n# Heading\r\nBody line.`;
  const parsedWs = parseSkillFrontmatter(trailingWhitespace, 'fallback');
  assert.equal(parsedWs.name, 'ws-skill');
  assert.equal(parsedWs.description, 'Works with spaces');
  assert.match(parsedWs.body, /^# Heading/);

  const emptyFrontmatterOnly = `---\n---`;
  const parsedEmptyOnly = parseSkillFrontmatter(emptyFrontmatterOnly, 'empty-skill');
  assert.equal(parsedEmptyOnly.name, 'empty-skill');
  assert.equal(parsedEmptyOnly.description, '');
  assert.equal(parsedEmptyOnly.body, '');

  const emptyFrontmatterWithRuleInBody = `---  \n---\t\n# Empty FM\n\nActual description.\n\n---\nMore text`;
  const parsedEmptyWithBody = parseSkillFrontmatter(emptyFrontmatterWithRuleInBody, 'empty-skill');
  assert.equal(parsedEmptyWithBody.name, 'empty-skill');
  assert.equal(parsedEmptyWithBody.description, 'Actual description.');
  assert.equal(parsedEmptyWithBody.body, '# Empty FM\n\nActual description.\n\n---\nMore text');
});

test('expandHome resolves ~ and ~/ paths', () => {
  assert.equal(expandHome('~', '/Users/test'), '/Users/test');
  assert.equal(expandHome('~/my-skills', '/Users/test'), path.join('/Users/test', 'my-skills'));
  assert.equal(expandHome('/abs/path', '/Users/test'), '/abs/path');
});

test('discoverSkills handles project precedence, symlinks, broken symlinks, plugins, extraPaths, and sorting', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-gw-skills-'));
  const workspaceDir = path.join(tmpRoot, 'workspace');
  const homeDir = path.join(tmpRoot, 'home');

  try {
    // Project skill (should override global skill with the same name "shared-skill")
    const projSkillDir = path.join(workspaceDir, '.agents', 'skills', 'shared-skill');
    await fs.mkdir(projSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(projSkillDir, 'SKILL.md'),
      '---\nname: shared-skill\ndescription: Project override\n---\nProject body',
      'utf8'
    );

    // Project plugin skill
    const projPluginSkillDir = path.join(
      workspaceDir,
      '.agents',
      'plugins',
      'local-plug',
      'skills',
      'alpha-proj'
    );
    await fs.mkdir(projPluginSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(projPluginSkillDir, 'SKILL.md'),
      '---\nname: alpha-proj\ndescription: Project plugin skill\n---\nBody',
      'utf8'
    );

    // Global skill in ~/.agents/skills + symlink to it from ~/.gemini/config/skills
    const agentsSkillDir = path.join(homeDir, '.agents', 'skills', 'symlinked-skill');
    await fs.mkdir(agentsSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(agentsSkillDir, 'SKILL.md'),
      '---\nname: symlinked-skill\ndescription: Symlinked global skill\n---\nBody',
      'utf8'
    );

    const geminiSkillsRoot = path.join(homeDir, '.gemini', 'config', 'skills');
    await fs.mkdir(geminiSkillsRoot, { recursive: true });
    await fs.symlink(agentsSkillDir, path.join(geminiSkillsRoot, 'symlinked-skill'));

    // Broken symlink should be ignored gracefully
    await fs.symlink(
      path.join(tmpRoot, 'does-not-exist'),
      path.join(geminiSkillsRoot, 'broken-link')
    );

    // Global skill with same name as project skill (should be skipped because project wins)
    const globalDupDir = path.join(geminiSkillsRoot, 'shared-skill');
    await fs.mkdir(globalDupDir, { recursive: true });
    await fs.writeFile(
      path.join(globalDupDir, 'SKILL.md'),
      '---\nname: shared-skill\ndescription: Global version\n---\nGlobal body',
      'utf8'
    );

    // Global plugin skill
    const globalPluginSkillDir = path.join(
      homeDir,
      '.gemini',
      'config',
      'plugins',
      'my-plugin',
      'skills',
      'plugin-tool'
    );
    await fs.mkdir(globalPluginSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(globalPluginSkillDir, 'SKILL.md'),
      '---\nname: plugin-tool\ndescription: From plugin\n---\nBody',
      'utf8'
    );

    // Extra custom skill path with ~
    const extraSkillDir = path.join(homeDir, 'custom-skills', 'zebra-custom');
    await fs.mkdir(extraSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(extraSkillDir, 'SKILL.md'),
      '---\nname: zebra-custom\ndescription: Custom extra skill\n---\nBody',
      'utf8'
    );

    const skills = await discoverSkills({
      workspaceRoots: [workspaceDir],
      homeDir,
      extraPaths: ['~/custom-skills']
    });

    assert.deepEqual(
      skills.map((s) => `${s.scope}:${s.name}`),
      [
        'project:alpha-proj',
        'project:shared-skill',
        'global:plugin-tool',
        'global:symlinked-skill',
        'global:zebra-custom'
      ]
    );

    const shared = skills.find((s) => s.name === 'shared-skill');
    assert.equal(shared?.description, 'Project override');

    const loaded = await loadSkillContent(shared.filePath, 10);
    assert.match(loaded, /\[Truncated after 10 characters\]$/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
