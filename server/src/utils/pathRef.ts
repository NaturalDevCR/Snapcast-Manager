/**
 * True when `text` mentions `path` as a whole path, not merely as the prefix
 * of a longer one.
 *
 * FIFO paths are built from the source name, so one is often a prefix of
 * another: "Rock" gives `snapfifo_rock` and "Rock 2" gives `snapfifo_rock_2`.
 * A plain `includes()` made every edit or delete of "Rock" also match the
 * lines that belong to "Rock 2".
 */
export function mentionsPath(text: string, path: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(path, from);
    if (at === -1) return false;
    const next = text[at + path.length];
    if (next === undefined || !/[\w.\-/]/.test(next)) return true;
    from = at + 1;
  }
}
