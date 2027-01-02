// Parses systemd unit files for two callers: the raw radio unit editor, which
// must not change who or what a unit runs, and the startup migration, which
// must recognize units this app generated. This protects reliability against
// mistakes. It is not a security boundary: see SECURITY.md.
import { run } from './exec';

/** Unprivileged account for generated radio and snapclient units. */
export const UNPRIVILEGED_USER = 'snapaudio';
export const UNPRIVILEGED_GROUP = 'audio';

const PROTECTED_DIRECTIVE_RE =
  /^(ExecStart\w*|ExecStop\w*|ExecReload|ExecCondition|User|Group|DynamicUser|SupplementaryGroups|Environment\w*|PAMName|AmbientCapabilities)$/;

interface UnitDirective {
  key: string;
  value: string;
}

// Mirrors systemd's config parser so nothing it would apply can be hidden from
// this check. Comments are dropped before continuation handling, so a comment
// never continues and never ends a continuation. An even run of trailing
// backslashes is escaped, not a continuation. CR, LF and NUL all end a line.
function logicalLines(content: string): string[] {
  const lines: string[] = [];
  let continuation: string | null = null;
  for (const raw of content.split(/\r\n|\n\r|[\n\r\0]/)) {
    const line = raw.trimStart();
    if (line.startsWith('#') || line.startsWith(';')) continue;
    const joined: string = (continuation ?? '') + line;
    const trailingBackslashes = joined.match(/\\*$/)![0].length;
    if (trailingBackslashes % 2 === 1) {
      continuation = joined.slice(0, -1) + ' ';
    } else {
      lines.push(joined);
      continuation = null;
    }
  }
  if (continuation !== null) lines.push(continuation);
  return lines;
}

function parseUnitDirectives(content: string): UnitDirective[] {
  const directives: UnitDirective[] = [];
  for (const raw of logicalLines(content)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('[')) continue;
    const match = line.match(/^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/);
    if (match) directives.push({ key: match[1]!, value: match[2]! });
  }
  return directives;
}

/** Every value of `key`, in file order. */
export function directiveValues(content: string, key: string): string[] {
  return parseUnitDirectives(content)
    .filter(d => d.key === key)
    .map(d => d.value);
}

function protectedDirectives(content: string): UnitDirective[] {
  return parseUnitDirectives(content).filter(d => PROTECTED_DIRECTIVE_RE.test(d.key));
}

/**
 * Throws if `content` differs from `baseline` in any protected directive.
 * Order counts, because reordering Exec lines changes behavior.
 */
export function assertProtectedDirectivesUnchanged(content: string, baseline: string): void {
  const next = protectedDirectives(content);
  const current = protectedDirectives(baseline);
  const keys = new Set([...next, ...current].map(d => d.key));
  const changed = [...keys].filter(key => {
    const pick = (list: UnitDirective[]) => JSON.stringify(list.filter(d => d.key === key).map(d => d.value));
    return pick(next) !== pick(current);
  });
  if (changed.length > 0) {
    throw new Error(
      `Cannot change protected unit directive(s): ${changed.sort().join(', ')}. ` +
      'Edit the pipe source settings instead.',
    );
  }
}

/**
 * Free text as a single-line unit value such as Description=. Doubles `%`,
 * which systemd expands, and drops what would end or continue the line, for
 * names stored before they were validated.
 */
export function unitText(text: string): string {
  return escapeSpecifiers(text.replace(/\p{Cc}+/gu, ' ').replace(/\\/g, '/'));
}

/** `%` starts a systemd specifier (`%C` is the cache directory); `%%` is a literal one. */
export function escapeSpecifiers(text: string): string {
  return text.replace(/%/g, '%%');
}

/** False on any `id` failure, so callers can skip work and warn. */
export async function unprivilegedUserExists(): Promise<boolean> {
  try {
    await run('id', ['-u', UNPRIVILEGED_USER]);
    return true;
  } catch {
    return false;
  }
}
