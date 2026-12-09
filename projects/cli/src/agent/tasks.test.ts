import { afterEach, beforeEach, describe, it, expect } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadTasks } from './tasks.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cradle-tasks-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function addTask(name: string, content: string): Promise<void> {
  await writeFile(join(dir, name), content, 'utf8');
}

const validFrontmatter = ['---', "cron: '0 9 * * 1-5'", '---', 'Do the thing.', ''].join('\n');

describe('loadTasks', () => {
  it('should return no tasks and no warnings for an empty directory', async () => {
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('should load a task with all supported frontmatter keys', async () => {
    await addTask(
      'standup.md',
      [
        '---',
        'name: Daily standup report',
        'description: Summarize commits.',
        "cron: '0 9 * * 1-5'",
        '---',
        '',
        'Read the git log and write a summary.',
        ''
      ].join('\n')
    );
    const result = await loadTasks(dir);
    expect(result.warnings).toEqual([]);
    expect(result.tasks).toEqual([
      {
        slug: 'standup',
        name: 'Daily standup report',
        cron: '0 9 * * 1-5',
        description: 'Summarize commits.',
        prompt: 'Read the git log and write a summary.'
      }
    ]);
  });

  it('should default name to the slug when name is absent', async () => {
    await addTask('backup.md', validFrontmatter);
    const result = await loadTasks(dir);
    expect(result.warnings).toEqual([]);
    expect(result.tasks).toEqual([
      {
        slug: 'backup',
        name: 'backup',
        cron: '0 9 * * 1-5',
        prompt: 'Do the thing.'
      }
    ]);
  });

  it('rejects a task that declares the removed cwd key', async () => {
    await addTask('a.md', "---\ncron: '@daily'\ncwd: /old/project\n---\nDo it.\n");
    const result = await loadTasks(dir);
    expect(result.warnings).toEqual([`${join(dir, 'a.md')}: unknown frontmatter keys: cwd — task ignored`]);
    expect(result.tasks).toEqual([]);
  });

  it('should sort tasks by slug', async () => {
    await addTask('zebra.md', validFrontmatter);
    await addTask('alpha.md', validFrontmatter);
    await addTask('mid.md', validFrontmatter);
    const result = await loadTasks(dir);
    expect(result.tasks.map(task => task.slug)).toEqual(['alpha', 'mid', 'zebra']);
  });

  it('should trim leading/trailing blank lines from the body but keep it otherwise verbatim', async () => {
    await addTask('a.md', ['---', "cron: '0 9 * * 1-5'", '---', '', '', 'Line one.', 'Line two.', '', ''].join('\n'));
    const result = await loadTasks(dir);
    expect(result.tasks[0]?.prompt).toBe('Line one.\nLine two.');
  });

  it('should ignore non-.md files, warning', async () => {
    await addTask('notes.txt', 'not a task');
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([]);
    expect(result.warnings).toEqual([`${join(dir, 'notes.txt')}: only .md files are read from tasks/ — ignored`]);
  });

  it('should ignore subdirectories, warning', async () => {
    await mkdir(join(dir, 'nested'));
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([]);
    expect(result.warnings).toEqual([`${join(dir, 'nested')}: subdirectories are not supported in tasks/ — ignored`]);
  });

  it('loads the whole prompt when frontmatter is absent', async () => {
    await addTask('a.md', 'Just a prompt, no frontmatter.\n');
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([{ slug: 'a', name: 'a', prompt: 'Just a prompt, no frontmatter.' }]);
    expect(result.warnings).toEqual([]);
  });

  it('should warn and drop a file whose frontmatter has no closing ---', async () => {
    await addTask('a.md', ['---', "cron: '0 9 * * 1-5'"].join('\n'));
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([]);
    expect(result.warnings).toEqual([`${join(dir, 'a.md')}: YAML frontmatter is missing its closing "---" — ignored`]);
  });

  it('should handle CRLF line endings in the frontmatter delimiters', async () => {
    await addTask('a.md', "---\r\ncron: '0 9 * * 1-5'\r\n---\r\nDo it.\r\n");
    const result = await loadTasks(dir);
    expect(result.warnings).toEqual([]);
    expect(result.tasks[0]?.prompt).toBe('Do it.');
  });

  it('should warn and drop a file whose YAML fails to parse', async () => {
    await addTask('a.md', ['---', 'cron: [unterminated', '---', 'Do it.', ''].join('\n'));
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(new RegExp(`^${join(dir, 'a.md')}: frontmatter is not valid YAML:`));
  });

  it('should warn and drop a file whose frontmatter does not parse to a mapping', async () => {
    await addTask('a.md', ['---', '- just', '- a', '- list', '---', 'Do it.', ''].join('\n'));
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([]);
    expect(result.warnings).toEqual([`${join(dir, 'a.md')}: frontmatter must be a YAML mapping — ignored`]);
  });

  it.each(['name: Manual task\n', ''])('loads a manual task without cron (frontmatter %j)', async frontmatter => {
    await addTask('a.md', `---\n${frontmatter}---\nDo it.\n`);
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([{ slug: 'a', name: frontmatter ? 'Manual task' : 'a', prompt: 'Do it.' }]);
    expect(result.warnings).toEqual([]);
  });

  it.each(['5', 'false', '', 'null', '[]'])('warns and drops a task with cron: %s', async value => {
    await addTask('a.md', `---\ncron: ${value}\n---\nDo it.\n`);
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([]);
    expect(result.warnings).toEqual([`${join(dir, 'a.md')}: cron must be a non-empty string — ignored`]);
  });

  it('should warn and drop when cron is empty after trimming', async () => {
    await addTask('a.md', ['---', "cron: '   '", '---', 'Do it.', ''].join('\n'));
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([]);
    expect(result.warnings).toEqual([`${join(dir, 'a.md')}: cron must be a non-empty string — ignored`]);
  });

  it('should warn and drop when the body is empty after trimming', async () => {
    await addTask('a.md', ['---', "cron: '0 9 * * 1-5'", '---', '   ', ''].join('\n'));
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([]);
    expect(result.warnings).toEqual([
      `${join(dir, 'a.md')}: body is empty — a task with no prompt does nothing — ignored`
    ]);
  });

  it('should warn and drop when the slug does not match the allowed shape', async () => {
    await addTask('.hidden.md', validFrontmatter);
    const result = await loadTasks(dir);
    expect(result.tasks).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(`${join(dir, '.hidden.md')}: filename must match`);
  });

  it('drops a task with an unknown frontmatter key', async () => {
    await addTask('a.md', ['---', "crom: '@daily'", '---', 'Do it.', ''].join('\n'));
    const result = await loadTasks(dir);
    expect(result.warnings).toEqual([`${join(dir, 'a.md')}: unknown frontmatter keys: crom — task ignored`]);
    expect(result.tasks).toEqual([]);
    expect(result.fileSlugs).toEqual(['a']);
  });

  it('should warn but keep the task when name is present but not a string', async () => {
    await addTask('a.md', ['---', "cron: '0 9 * * 1-5'", 'name: 5', '---', 'Do it.', ''].join('\n'));
    const result = await loadTasks(dir);
    expect(result.warnings).toEqual([`${join(dir, 'a.md')}: name must be a string — ignored`]);
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]?.name).toBe('a');
  });

  it('should warn but keep the task when description is present but not a string', async () => {
    await addTask('a.md', ['---', "cron: '0 9 * * 1-5'", 'description: 5', '---', 'Do it.', ''].join('\n'));
    const result = await loadTasks(dir);
    expect(result.warnings).toEqual([`${join(dir, 'a.md')}: description must be a string — ignored`]);
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]?.description).toBeUndefined();
  });

  it('should not stop other tasks from loading when one is malformed', async () => {
    await addTask('bad.md', '---\ncron: 42\n---\nInvalid cron.\n');
    await addTask('good.md', validFrontmatter);
    const result = await loadTasks(dir);
    expect(result.tasks.map(task => task.slug)).toEqual(['good']);
    expect(result.warnings).toHaveLength(1);
  });

  it('should follow a symlinked .md file so tasks can be shared between agents', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'cradle-tasks-outside-'));
    try {
      await writeFile(join(outside, 'shared.md'), validFrontmatter, 'utf8');
      await symlink(join(outside, 'shared.md'), join(dir, 'linked.md'));
      const result = await loadTasks(dir);
      expect(result.tasks.map(task => task.slug)).toEqual(['linked']);
      expect(result.warnings).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('should warn, not silently drop, when a broken symlink cannot be read', async () => {
    await symlink(join(dir, 'does-not-exist.md'), join(dir, 'dangling.md'));
    await writeFile(join(dir, 'good.md'), validFrontmatter, 'utf8');
    const result = await loadTasks(dir);
    expect(result.tasks.map(task => task.slug)).toEqual(['good']);
    // Silence would make the task vanish from list and install with
    // nothing to explain the absence.
    expect(result.warnings).toEqual([`${join(dir, 'dangling.md')}: could not be read — broken symlink? — ignored`]);
  });
});
