/**
 * markdown-trailing-newlines — preserves the original document's trailing
 * newline suffix across TipTap/tiptap-markdown serialization.
 *
 * `tiptap-markdown`'s `getMarkdown()` strips trailing newlines (`\n`, `\r\n`,
 * `\n\n`, ...). Without restoring the loaded content's trailing-newline suffix,
 * every rich-mode edit rewrites the file's ending and creates a spurious diff.
 */

const TRAILING_NEWLINES_RE = /(?:\r\n|\n)+$/;

/**
 * Extracts the exact trailing newline sequence from `text` (`""` when none).
 */
export function extractTrailingNewlines(text: string): string {
  const match = TRAILING_NEWLINES_RE.exec(text);
  return match ? match[0] : '';
}

/**
 * Replaces any trailing newlines on `serialized` with `trailingNewlines`.
 * Leaves empty documents (`serialized === ''` and no front-matter) untouched
 * only if `serialized` is completely empty and has no content to terminate.
 */
export function applyTrailingNewlines(serialized: string, trailingNewlines: string): string {
  const stripped = serialized.replace(TRAILING_NEWLINES_RE, '');
  if (stripped.length === 0) return trailingNewlines;
  return `${stripped}${trailingNewlines}`;
}
