/**
 * scratch-field — inline question fields (`:check[...]`, `:choice[...]{options="..."}`,
 * `:input[...]{placeholder="..."}`) for the WYSIWYG markdown editor.
 *
 * Implements one inline atom TipTap node (`scratchField`) with:
 * - A `markdown-it` inline rule that parses the three generic-directive forms
 *   and leaves malformed syntax untouched as literal text.
 * - `parseHTML` / `renderHTML` round-tripping through `span[data-type="scratch-field"]`
 *   so `tiptap-markdown`'s HTML bridge preserves all attributes verbatim.
 * - A `tiptap-markdown` serializer that writes back the exact directive syntax
 *   with `]` and `\` backslash-escaped inside `[...]` and attribute quotes escaped.
 * - Optional React NodeView (`addNodeView`) in browser mode; skipped cleanly when
 *   configured with `headless: true` for Node tests.
 */

import { Node, mergeAttributes } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { ReactNodeViewRenderer } from '@tiptap/react';
import type MarkdownIt from 'markdown-it';
import type StateInline from 'markdown-it/lib/rules_inline/state_inline';
import { ScratchFieldView } from '../components/scratch-field-view';

export type ScratchFieldKind = 'check' | 'choice' | 'input';

export interface ScratchFieldAttrs {
  kind: ScratchFieldKind;
  value: string;
  options: string[];
  placeholder: string;
}
export interface ParsedScratchField {
  kind: ScratchFieldKind;
  value: string;
  options: string[];
  placeholder: string;
  /** Exclusive end index in `src` of the matched directive. */
  end: number;
}

const SCRATCH_FIELD_PLUGIN_SYMBOL = Symbol.for('chainglass.markdown-it.scratchFieldInstalled');

// ---------------------------------------------------------------------------
// Escaping / unescaping helpers
// ---------------------------------------------------------------------------

/**
 * Escapes `\` and `]` inside bracket content, and strips newlines so answers
 * remain strictly single-line.
 */
export function escapeBracketValue(value: string): string {
  const singleLine = value.replace(/\r?\n/g, ' ');
  return singleLine.replace(/\\/g, '\\\\').replace(/\]/g, '\\]');
}

/**
 * Unescapes `\]` and `\\` inside bracket content. Any other `\x` sequence is
 * kept literally so characters are never silently lost.
 */
export function unescapeBracketValue(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === ']' || next === '\\') {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function escapeAttrValue(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function unescapeAttrValue(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === '"' || next === '\\') {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Splits a `|`-separated options attribute string, trimming each option and
 * dropping empty entries.
 */
export function parseOptionsString(raw: string): string[] {
  return raw
    .split('|')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

// ---------------------------------------------------------------------------
// Directive parser & serializer (pure functions — easy to test directly too)
// ---------------------------------------------------------------------------

interface ParsedAttrBlock {
  attrs: Map<string, string>;
  end: number;
}

/**
 * Parses `{key="value" ...}` starting at `start` (which must point to `{`).
 * Returns null if the attribute block is malformed or contains newlines.
 */
function parseAttrBlock(src: string, start: number, max: number): ParsedAttrBlock | null {
  if (start >= max || src.charCodeAt(start) !== 0x7b /* { */) {
    return null;
  }
  const attrs = new Map<string, string>();
  let pos = start + 1;

  while (pos < max) {
    // Skip horizontal whitespace between attributes.
    while (pos < max && (src[pos] === ' ' || src[pos] === '\t')) {
      pos += 1;
    }
    if (pos >= max) return null;

    if (src.charCodeAt(pos) === 0x7d /* } */) {
      return { attrs, end: pos + 1 };
    }

    // Parse attribute name: [a-zA-Z_][a-zA-Z0-9_-]*
    const keyStart = pos;
    while (pos < max && /[a-zA-Z0-9_-]/.test(src[pos] ?? '')) {
      pos += 1;
    }
    if (pos === keyStart) return null;
    const key = src.slice(keyStart, pos);

    // Must be `="..."`
    if (pos >= max || src[pos] !== '=') return null;
    pos += 1;
    if (pos >= max || src[pos] !== '"') return null;
    pos += 1;

    const valStart = pos;
    let closed = false;
    while (pos < max) {
      const ch = src[pos];
      if (ch === '\n' || ch === '\r') return null;
      if (ch === '\\' && pos + 1 < max) {
        const next = src[pos + 1];
        if (next === '\n' || next === '\r') return null;
        pos += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        break;
      }
      pos += 1;
    }
    if (!closed) return null;

    const rawVal = src.slice(valStart, pos);
    attrs.set(key, unescapeAttrValue(rawVal));
    pos += 1; // consume closing '"'

    // After a quoted value, require whitespace or `}`
    if (pos < max && src[pos] !== '}' && src[pos] !== ' ' && src[pos] !== '\t') {
      return null;
    }
  }

  return null;
}

/**
 * Attempts to parse one scratch field directive starting at `start` in `src`.
 * Returns `null` if the text at `start` is not a valid `:check`, `:choice`, or `:input` field.
 */
export function parseScratchFieldAt(
  src: string,
  start: number,
  max: number = src.length
): ParsedScratchField | null {
  if (start >= max || src.charCodeAt(start) !== 0x3a /* : */) {
    return null;
  }

  // Avoid matching mid-identifier (e.g. `foo:check[ ]` or `http://...`).
  if (start > 0 && /[a-zA-Z0-9_]/.test(src[start - 1] ?? '')) {
    return null;
  }

  let kind: ScratchFieldKind;
  let pos: number;

  if (src.startsWith(':check[', start)) {
    kind = 'check';
    pos = start + ':check['.length;
  } else if (src.startsWith(':choice[', start)) {
    kind = 'choice';
    pos = start + ':choice['.length;
  } else if (src.startsWith(':input[', start)) {
    kind = 'input';
    pos = start + ':input['.length;
  } else {
    return null;
  }

  // Scan bracket content up to unescaped `]`. Newlines invalidate the field.
  const bracketStart = pos;
  let bracketEnd = -1;
  while (pos < max) {
    const ch = src[pos];
    if (ch === '\n' || ch === '\r') {
      return null;
    }
    if (ch === '\\' && pos + 1 < max) {
      const next = src[pos + 1];
      if (next === '\n' || next === '\r') return null;
      pos += 2;
      continue;
    }
    if (ch === ']') {
      bracketEnd = pos;
      pos += 1;
      break;
    }
    pos += 1;
  }
  if (bracketEnd === -1) {
    return null;
  }

  const rawBracket = src.slice(bracketStart, bracketEnd);
  const value = unescapeBracketValue(rawBracket);

  if (kind === 'check') {
    // `:check[ ]` or `:check[x]` (also accept uppercase X as checked).
    if (value !== ' ' && value !== 'x' && value !== 'X') {
      return null;
    }
    // `:check[...]` does not take attributes; if `{` follows immediately, reject so
    // malformed `:check[ ]{foo="bar"}` stays literal text.
    if (pos < max && src[pos] === '{') {
      return null;
    }
    return {
      kind: 'check',
      value: value === ' ' ? ' ' : 'x',
      options: [],
      placeholder: '',
      end: pos,
    };
  }

  if (kind === 'choice') {
    // `:choice[val]{options="a|b"}` requires an `{options="..."}` block with >= 1 option.
    const attrBlock = parseAttrBlock(src, pos, max);
    if (!attrBlock) return null;
    // Reject unknown attributes so malformed syntax stays literal.
    for (const key of attrBlock.attrs.keys()) {
      if (key !== 'options') return null;
    }
    const rawOptions = attrBlock.attrs.get('options');
    if (rawOptions === undefined) return null;
    const options = parseOptionsString(rawOptions);
    if (options.length === 0) return null;

    return {
      kind: 'choice',
      value,
      options,
      placeholder: '',
      end: attrBlock.end,
    };
  }

  // kind === 'input'
  // `:input[val]` or `:input[val]{placeholder="..."}`
  let placeholder = '';
  let end = pos;
  if (pos < max && src[pos] === '{') {
    const attrBlock = parseAttrBlock(src, pos, max);
    if (!attrBlock) return null;
    for (const key of attrBlock.attrs.keys()) {
      if (key !== 'placeholder') return null;
    }
    placeholder = attrBlock.attrs.get('placeholder') ?? '';
    end = attrBlock.end;
  }

  return {
    kind: 'input',
    value,
    options: [],
    placeholder,
    end,
  };
}

/**
 * Serializes a `scratchField` node back to its exact inline markdown directive.
 */
export function serializeScratchField(attrs: ScratchFieldAttrs): string {
  if (attrs.kind === 'check') {
    const checked = attrs.value === 'x' || attrs.value === 'X';
    return checked ? ':check[x]' : ':check[ ]';
  }

  const escapedValue = escapeBracketValue(attrs.value ?? '');

  if (attrs.kind === 'choice') {
    const opts = (attrs.options ?? []).map((o) => o.trim()).filter((o) => o.length > 0);
    return `:choice[${escapedValue}]{options="${escapeAttrValue(opts.join('|'))}"}`;
  }

  const placeholder = attrs.placeholder ?? '';
  if (placeholder.length > 0) {
    return `:input[${escapedValue}]{placeholder="${escapeAttrValue(placeholder)}"}`;
  }
  return `:input[${escapedValue}]`;
}

// ---------------------------------------------------------------------------
// markdown-it plugin
// ---------------------------------------------------------------------------

function scratchFieldInlineRule(state: StateInline, silent: boolean): boolean {
  const parsed = parseScratchFieldAt(state.src, state.pos, state.posMax);
  if (!parsed) {
    return false;
  }

  if (!silent) {
    const token = state.push('scratch_field', 'span', 0);
    token.attrSet('data-type', 'scratch-field');
    token.attrSet('data-kind', parsed.kind);
    token.attrSet('data-value', parsed.value);
    if (parsed.options.length > 0) {
      token.attrSet('data-options', JSON.stringify(parsed.options));
    }
    if (parsed.placeholder.length > 0) {
      token.attrSet('data-placeholder', parsed.placeholder);
    }
  }

  state.pos = parsed.end;
  return true;
}

export function scratchFieldMarkdownItPlugin(md: MarkdownIt): void {
  // tiptap-markdown invokes `parse.setup(md)` on every `parse()` call, so guard
  // against registering duplicate inline rules on the same MarkdownIt instance.
  const tagged = md as MarkdownIt & { [SCRATCH_FIELD_PLUGIN_SYMBOL]?: boolean };
  if (tagged[SCRATCH_FIELD_PLUGIN_SYMBOL]) {
    return;
  }
  tagged[SCRATCH_FIELD_PLUGIN_SYMBOL] = true;

  md.inline.ruler.before('text', 'scratch_field', scratchFieldInlineRule);
  md.renderer.rules.scratch_field = (tokens, idx, _options, _env, self) => {
    const token = tokens[idx];
    if (!token) return '';
    return `<span${self.renderAttrs(token)}></span>`;
  };
}

// ---------------------------------------------------------------------------
// TipTap Node Extension
// ---------------------------------------------------------------------------

function parseOptionsAttr(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
    }
  } catch {
    // Fallback to pipe-delimited parsing if HTML attribute was hand-authored.
    return parseOptionsString(raw);
  }
  return [];
}

function normalizeKind(raw: string | null): ScratchFieldKind {
  if (raw === 'check' || raw === 'choice' || raw === 'input') {
    return raw;
  }
  return 'input';
}

export const ScratchFieldBase = Node.create({
  name: 'scratchField',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      kind: {
        default: 'input',
        parseHTML: (element: HTMLElement) => normalizeKind(element.getAttribute('data-kind')),
        renderHTML: (attributes: Record<string, unknown>) => ({
          'data-kind': String(attributes.kind ?? 'input'),
        }),
      },
      value: {
        default: '',
        parseHTML: (element: HTMLElement) => element.getAttribute('data-value') ?? '',
        renderHTML: (attributes: Record<string, unknown>) => ({
          'data-value': typeof attributes.value === 'string' ? attributes.value : '',
        }),
      },
      options: {
        default: [],
        parseHTML: (element: HTMLElement) => parseOptionsAttr(element.getAttribute('data-options')),
        renderHTML: (attributes: Record<string, unknown>) => {
          const opts = Array.isArray(attributes.options) ? attributes.options : [];
          return opts.length > 0 ? { 'data-options': JSON.stringify(opts) } : {};
        },
      },
      placeholder: {
        default: '',
        parseHTML: (element: HTMLElement) => element.getAttribute('data-placeholder') ?? '',
        renderHTML: (attributes: Record<string, unknown>) => {
          const ph = typeof attributes.placeholder === 'string' ? attributes.placeholder : '';
          return ph.length > 0 ? { 'data-placeholder': ph } : {};
        },
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="scratch-field"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'scratch-field' })];
  },

  addStorage() {
    return {
      markdown: {
        serialize(state: { write: (text: string) => void }, node: ProseMirrorNode) {
          const attrs: ScratchFieldAttrs = {
            kind: normalizeKind(typeof node.attrs.kind === 'string' ? node.attrs.kind : null),
            value: typeof node.attrs.value === 'string' ? node.attrs.value : '',
            options: Array.isArray(node.attrs.options)
              ? node.attrs.options.filter((o: unknown): o is string => typeof o === 'string')
              : [],
            placeholder: typeof node.attrs.placeholder === 'string' ? node.attrs.placeholder : '',
          };
          state.write(serializeScratchField(attrs));
        },
        parse: {
          setup(md: MarkdownIt) {
            md.use(scratchFieldMarkdownItPlugin);
          },
        },
      },
    };
  },
});

/**
 * Browser extension with the inline React NodeView attached.
 * Headless Node tests use `ScratchFieldBase` directly via `buildMarkdownExtensions({ headless: true })`.
 */
export const ScratchField = ScratchFieldBase.extend({
  addNodeView() {
    return ReactNodeViewRenderer(ScratchFieldView);
  },
});
