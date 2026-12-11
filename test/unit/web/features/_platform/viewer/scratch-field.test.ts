/**
 * scratch-field.test.ts — round-trip, escaping, and malformed-syntax tests for
 * inline scratchpad question fields (`:check`, `:choice`, `:input`).
 *
 * Uses headless TipTap (`buildMarkdownExtensions({ headless: true })`) for
 * parse -> serialize round-trip assertions and direct unit assertions on
 * `parseScratchFieldAt` / `serializeScratchField`.
 */

import { Editor } from '@tiptap/core';
import { describe, expect, it } from 'vitest';

import { buildMarkdownExtensions } from '../../../../../../apps/web/src/features/_platform/viewer/lib/build-markdown-extensions';
import {
  escapeBracketValue,
  parseScratchFieldAt,
  serializeScratchField,
  unescapeBracketValue,
} from '../../../../../../apps/web/src/features/_platform/viewer/lib/scratch-field';

function createHeadlessEditor(content: string): Editor {
  return new Editor({
    extensions: buildMarkdownExtensions({ headless: true }),
    content,
  });
}

function getMarkdown(editor: Editor): string {
  const storage = editor.storage as { markdown?: { getMarkdown: () => string } };
  return storage.markdown?.getMarkdown() ?? '';
}

function roundTrip(md: string): string {
  const editor = createHeadlessEditor(md);
  try {
    return getMarkdown(editor);
  } finally {
    editor.destroy();
  }
}

describe('scratch-field — bracket escaping helpers', () => {
  it('escapes and unescapes ] and \\ losslessly', () => {
    const samples = [
      'plain text',
      'a]b',
      'path\\to\\file',
      'mix \\] and \\\\ and ]',
      'trailing\\',
      ']]]',
    ];
    for (const sample of samples) {
      const escaped = escapeBracketValue(sample);
      expect(escaped).not.toMatch(/(^|[^\\])(\\\\)*\]/);
      expect(unescapeBracketValue(escaped)).toBe(sample);
    }
  });

  it('flattens newlines to spaces on write so answers stay single-line', () => {
    expect(escapeBracketValue('line1\nline2\r\nline3')).toBe('line1 line2 line3');
  });
});

describe('scratch-field — headless TipTap round-trip fidelity', () => {
  it('round-trips a mixed document byte-identically when untouched', () => {
    const doc = [
      '# Release Decisions',
      '',
      'Approve deploy :check[ ] and notify ops :check[x] before cutover.',
      '',
      'Ship today? :choice[]{options="yes|no"} — target env: :choice[staging]{options="dev|staging|prod|other"}.',
      '',
      'Rollout flag **required**: :input[]{placeholder="flag name"} and owner [docs](https://example.com) :input[jordan]{placeholder="owner"}.',
      '',
      'Escaped value :input[arr[0\\] \\\\ ok]{placeholder="expr"} beside **bold** and *italic* text.',
      '',
      'Two checks on one line :check[ ] :check[x] plus plain :input[done].',
      '',
      '- [ ] Existing task list item stays untouched',
      '- [x] Completed task with inline field :choice[yes]{options="yes|no|later"}',
    ].join('\n');

    expect(roundTrip(doc)).toBe(doc);
  });

  it('preserves custom "other" free-text answer inside :choice[...] byte-identically', () => {
    const doc = 'Target cluster: :choice[eu-west-2 [canary\\]]{options="dev|staging|prod|other"}';
    expect(roundTrip(doc)).toBe(doc);
  });

  it('mutating a single scratchField node attr changes ONLY that field bracket content', () => {
    const doc = [
      'First :check[ ] and second :choice[staging]{options="dev|staging|prod|other"} and third :input[old]{placeholder="flag name"}.',
      '',
      'Keep this untouched: :check[x] and :choice[]{options="yes|no|later"}.',
    ].join('\n');

    const editor = createHeadlessEditor(doc);
    try {
      // Find the second scratchField (choice) and update its value to a custom answer with `]`.
      let seen = 0;
      let targetPos = -1;
      editor.state.doc.descendants((node, pos) => {
        if (targetPos >= 0) return false;
        if (node.type.name === 'scratchField') {
          if (seen === 1) {
            targetPos = pos;
            return false;
          }
          seen += 1;
        }
        return true;
      });
      expect(targetPos).toBeGreaterThanOrEqual(0);

      const tr = editor.state.tr.setNodeMarkup(targetPos, undefined, {
        ...editor.state.doc.nodeAt(targetPos)?.attrs,
        value: 'canary [v2]',
      });
      editor.view.dispatch(tr);

      const expected = doc.replace(
        ':choice[staging]{options="dev|staging|prod|other"}',
        ':choice[canary [v2\\]]{options="dev|staging|prod|other"}'
      );
      expect(getMarkdown(editor)).toBe(expected);
    } finally {
      editor.destroy();
    }
  });

  it('parses escaped ] and \\ inside brackets into unescaped node attr values', () => {
    const doc = 'Expr: :input[a[1\\] \\\\ b]{placeholder="pattern"}';
    const editor = createHeadlessEditor(doc);
    try {
      let foundValue: string | null = null;
      let foundPlaceholder: string | null = null;
      editor.state.doc.descendants((node) => {
        if (node.type.name === 'scratchField') {
          foundValue = node.attrs.value as string;
          foundPlaceholder = node.attrs.placeholder as string;
          return false;
        }
        return true;
      });
      expect(foundValue).toBe('a[1] \\ b');
      expect(foundPlaceholder).toBe('pattern');
      expect(getMarkdown(editor)).toBe(doc);
    } finally {
      editor.destroy();
    }
  });

  it('trims whitespace around | in options and normalizes cleanly on serialize', () => {
    const parsed = parseScratchFieldAt(':choice[yes]{options=" yes | no | later "}', 0);
    expect(parsed).toEqual({
      kind: 'choice',
      value: 'yes',
      options: ['yes', 'no', 'later'],
      placeholder: '',
      end: ':choice[yes]{options=" yes | no | later "}'.length,
    });
    expect(
      serializeScratchField({
        kind: 'choice',
        value: 'yes',
        options: ['yes', 'no', 'later'],
        placeholder: '',
      })
    ).toBe(':choice[yes]{options="yes|no|later"}');
  });

  it('does not parse scratch field syntax inside inline code or fenced code blocks', () => {
    const doc = [
      'Literal inline `:check[ ]` and `:choice[]{options="yes|no"}`.',
      '',
      '```',
      ':input[hello]{placeholder="name"}',
      '```',
    ].join('\n');

    const editor = createHeadlessEditor(doc);
    try {
      let fieldCount = 0;
      editor.state.doc.descendants((node) => {
        if (node.type.name === 'scratchField') fieldCount += 1;
      });
      expect(fieldCount).toBe(0);
      expect(getMarkdown(editor)).toBe(doc);
    } finally {
      editor.destroy();
    }
  });
});

describe('scratch-field — malformed syntax stays literal text (zero character loss)', () => {
  const malformedCases: Array<{ name: string; input: string }> = [
    { name: 'unknown directive name', input: 'Keep :radio[a]{options="a|b"} literal.' },
    { name: 'check with invalid value', input: 'Bad check :check[yes] stays literal.' },
    { name: 'check with empty brackets', input: 'Empty check :check[] stays literal.' },
    { name: 'check with unexpected attrs', input: 'Check attrs :check[ ]{foo="bar"} stay.' },
    { name: 'choice missing options block', input: 'Bare choice :choice[a] stays literal.' },
    { name: 'choice with empty options', input: 'Empty opts :choice[]{options=""} stays.' },
    {
      name: 'choice with whitespace-only options',
      input: 'Blank opts :choice[]{options=" | "} stays.',
    },
    { name: 'choice with unknown attr', input: 'Bad attr :choice[]{foo="a|b"} stays.' },
    { name: 'unclosed bracket', input: 'Unclosed :input[hello world' },
    { name: 'unclosed attr brace', input: 'Unclosed brace :choice[a]{options="a|b"' },
    { name: 'unclosed attr quote', input: 'Unclosed quote :input[]{placeholder="oops}' },
    { name: 'newline inside bracket', input: 'Split :input[line1\nline2]{placeholder="x"}' },
    { name: 'mid-identifier colon', input: 'Prefix foo:check[ ] is not a directive.' },
    { name: 'input with unknown attr', input: 'Bad input attr :input[hi]{unknown="1"} stays.' },
  ];

  for (const { name, input } of malformedCases) {
    it(`leaves ${name} as plain text without creating a scratchField node`, () => {
      const editor = createHeadlessEditor(input);
      try {
        let fieldCount = 0;
        editor.state.doc.descendants((node) => {
          if (node.type.name === 'scratchField') fieldCount += 1;
        });
        expect(fieldCount).toBe(0);

        // ProseMirror textContent preserves every character of the malformed directive
        // (CommonMark soft-breaks normalize a single `\n` inside a paragraph to space).
        const text = editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n');
        expect(text).toBe(input.replace(/\n/g, ' '));
      } finally {
        editor.destroy();
      }
    });
  }
});
