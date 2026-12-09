// Loader for `tasks/*.md` — see /ARCHITECTURE.md. Each file is a
// headless Pi invocation: optional `cron`, `name`, and `description` in
// YAML frontmatter plus a Markdown body for the prompt. This is a
// COLLECTION of independent items, so a malformed entry warns-and-drops, the
// same precedent as packages.ts's `readPackageSpecs`, rather than failing the
// whole folder like folder.ts's single-file loading does — one broken
// task must not stop the others from loading. `cron` is kept as an
// opaque raw string here; `../schedule/cron.ts` owns parsing it.

import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

import { readTextIfExists } from '../setup/install.js';
import { getErrorMessage } from '../setup/utils.js';

export interface Task {
  /** Filename without `.md` — the identity used on the CLI and in timer labels. */
  readonly slug: string;
  /** Display label from frontmatter `name`; falls back to `slug`. */
  readonly name: string;
  /** Raw cron expression, unparsed. Omitted for a manual task. */
  readonly cron?: string;
  readonly description?: string;
  /** The markdown body — the prompt handed to pi. */
  readonly prompt: string;
}

export interface LoadedTasks {
  readonly tasks: readonly Task[];
  /** Task files on disk, including entries that failed to load. */
  readonly fileSlugs: readonly string[];
  readonly warnings: readonly string[];
}

/** Frontmatter parsed from YAML, before any key is validated — values are untyped until read. */
type FrontmatterRecord = { readonly [key: string]: unknown };

const FRONTMATTER_KEYS: readonly string[] = ['name', 'description', 'cron'];

// A slug becomes a launchd label and a systemd unit name, so its shape is
// guarded the same way aliases.ts's BARE_NAME guards an alias name.
const SLUG_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isTaskSlug(slug: string): boolean {
  return SLUG_SHAPE.test(slug);
}

export function missingTasksDirError(agentDir: string): Error {
  return new Error(`No tasks/ directory in ${agentDir}`);
}

/**
 * The "requested slug is not in `tasks/`" error, listing what is available — the same shape as
 * `aliases.ts`'s `bothMissedMessage`. Both `cradle task install/remove` and the headless
 * `cradle task run` path (`commands/run.ts`) report it, so it lives with the `Task` type.
 */
export function unknownTaskMessage(slug: string, tasks: readonly Task[]): string {
  const available =
    tasks.length > 0 ? ` (available: ${tasks.map(task => task.slug).join(', ')})` : ' (tasks/ is empty)';
  return `Unknown task "${slug}"${available}`;
}

export async function loadTasks(tasksDir: string): Promise<LoadedTasks> {
  const entries = await readdir(tasksDir, { withFileTypes: true });
  const warnings: string[] = [];
  const results = await Promise.all(entries.map(entry => readTaskEntry(tasksDir, entry, warnings)));
  const tasks = results.filter((task): task is Task => task !== null);
  return {
    tasks: [...tasks].sort((left, right) => left.slug.localeCompare(right.slug)),
    fileSlugs: entries
      .filter(entry => (entry.isFile() || entry.isSymbolicLink()) && extname(entry.name) === '.md')
      .map(entry => basename(entry.name, '.md')),
    warnings
  };
}

/** Anything in `tasks/` that isn't a `.md` file — a subdirectory or another file type — isn't a task at all. */
async function readTaskEntry(dir: string, entry: Dirent, warnings: string[]): Promise<Task | null> {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) {
    warnings.push(`${path}: subdirectories are not supported in tasks/ — ignored`);
    return null;
  }
  // Symlinks count as files here: the folder format tolerates a symlinked
  // `skills/`, so a task shared between agents by symlink must work too.
  // `readTextIfExists` follows the link; a broken one reads as absent.
  if (!entry.isFile() && !entry.isSymbolicLink()) {
    warnings.push(`${path}: only files are read from tasks/ — ignored`);
    return null;
  }
  if (extname(entry.name) !== '.md') {
    warnings.push(`${path}: only .md files are read from tasks/ — ignored`);
    return null;
  }
  return readTask(path, warnings);
}

async function readTask(path: string, warnings: string[]): Promise<Task | null> {
  const slug = basename(path, '.md');
  if (!isTaskSlug(slug)) {
    warnings.push(
      `${path}: filename must match ${SLUG_SHAPE.source} — a task slug becomes a launchd label and a ` +
        `systemd unit name — ignored`
    );
    return null;
  }
  const text = await readTextIfExists(path);
  if (text === undefined) {
    // Reached by a broken symlink, which `readTaskEntry` deliberately lets
    // through as a supported shape. Silence here would drop the task from
    // both `list` and `install` with nothing to explain the absence.
    warnings.push(`${path}: could not be read — broken symlink? — ignored`);
    return null;
  }
  const split = splitFrontmatter(text);
  if (split === null) {
    warnings.push(`${path}: YAML frontmatter is missing its closing "---" — ignored`);
    return null;
  }
  const frontmatter = parseFrontmatterYaml(split.frontmatter, path, warnings);
  if (frontmatter === null) return null;
  return buildTask({ slug, path, frontmatter, body: split.body, warnings });
}

interface FrontmatterSplit {
  readonly frontmatter: string;
  readonly body: string;
}

/**
 * A leading `---` line opens frontmatter, which must end with another
 * `---` line. Otherwise the entire file is the prompt.
 */
function splitFrontmatter(text: string): FrontmatterSplit | null {
  const lines = text.split('\n').map(line => line.replace(/\r$/, ''));
  if (lines[0] !== '---') return { frontmatter: '', body: text };
  const closingIndex = lines.indexOf('---', 1);
  if (closingIndex === -1) return null;
  return { frontmatter: lines.slice(1, closingIndex).join('\n'), body: lines.slice(closingIndex + 1).join('\n') };
}

function parseFrontmatterYaml(yaml: string, path: string, warnings: string[]): FrontmatterRecord | null {
  if (yaml.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(yaml);
  } catch (error) {
    warnings.push(`${path}: frontmatter is not valid YAML: ${getErrorMessage(error)} — ignored`);
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    warnings.push(`${path}: frontmatter must be a YAML mapping — ignored`);
    return null;
  }
  return parsed as FrontmatterRecord;
}

interface BuildTaskParams {
  readonly slug: string;
  readonly path: string;
  readonly frontmatter: FrontmatterRecord;
  readonly body: string;
  readonly warnings: string[];
}

function buildTask(params: BuildTaskParams): Task | null {
  const { slug, path, frontmatter, body, warnings } = params;
  const unknown = Object.keys(frontmatter).filter(key => !FRONTMATTER_KEYS.includes(key));
  if (unknown.length > 0) {
    warnings.push(`${path}: unknown frontmatter keys: ${unknown.join(', ')} — task ignored`);
    return null;
  }
  const cron = readCron(frontmatter, path, warnings);
  const name = readOptionalStringKey(frontmatter, 'name', path, warnings);
  const description = readOptionalStringKey(frontmatter, 'description', path, warnings);
  const prompt = body.trim();
  if (cron === null) return null;
  if (prompt === '') {
    warnings.push(`${path}: body is empty — a task with no prompt does nothing — ignored`);
    return null;
  }
  return {
    slug,
    name: name ?? slug,
    ...(cron !== undefined ? { cron } : {}),
    ...(description !== undefined ? { description } : {}),
    prompt
  };
}

function readCron(record: FrontmatterRecord, path: string, warnings: string[]): string | null | undefined {
  if (!Object.hasOwn(record, 'cron')) return undefined;
  const value = record['cron'];
  if (typeof value !== 'string' || value.trim() === '') {
    warnings.push(`${path}: cron must be a non-empty string — ignored`);
    return null;
  }
  // Stored raw — this module never parses cron, see the header comment.
  return value;
}

function readOptionalStringKey(
  record: FrontmatterRecord,
  key: string,
  path: string,
  warnings: string[]
): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    warnings.push(`${path}: ${key} must be a string — ignored`);
    return undefined;
  }
  return value;
}
