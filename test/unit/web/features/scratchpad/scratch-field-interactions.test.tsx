/**
 * scratch-field-interactions.test.tsx — DOM interaction + autosave tests for
 * inline scratchpad question fields (`:check`, `:choice`, `:input`) rendered in
 * `ScratchpadPanel` (Preview mode via `MarkdownWysiwygEditor`).
 *
 * Covers:
 * - Ticking an inline `:check[ ]` updates it to `:check[x]` and fires autosave
 * - Clicking a 2-option segmented `:choice[]{options="yes|no"}` toggle updates
 *   and autosaves `:choice[yes]{options="yes|no"}`
 * - Picking an option from a 3+ option `<select>` updates and autosaves
 * - Choosing `"other"` on `:choice[...]{options="...|other"}` reveals the inline
 *   free-text input, and typing writes the custom answer into `[...]` and saves
 * - Typing in `:input[]{placeholder="..."}` writes escaped bracket content and saves
 * - Each edit changes ONLY the targeted field's bracket content
 *
 * @vitest-environment jsdom
 */

import '@testing-library/jest-dom/vitest';
import type { CodeEditorProps } from '@/features/_platform/viewer';
import { MarkdownWysiwygEditor } from '@/features/_platform/viewer/components/markdown-wysiwyg-editor';
import {
  type ScratchItemDetail,
  type ScratchItemMeta,
  type ScratchSaveInput,
  type ScratchSaveResult,
  type ScratchpadClient,
  ScratchpadPanel,
} from '@/features/scratchpad';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

function FakeCodeEditor({ value, language, onChange }: CodeEditorProps) {
  return (
    <textarea
      data-testid="fake-code-editor"
      data-language={language}
      value={value}
      onChange={(event) => onChange?.(event.target.value)}
    />
  );
}

function makeFakeClient(initialContent: string) {
  const meta: ScratchItemMeta = {
    id: 'sp-0010',
    title: 'Inline Questions',
    description: 'Agent prompt with inline fields',
    format: 'md',
    createdAt: '2026-12-11T10:00:00.000Z',
    updatedAt: '2026-12-11T10:00:00.000Z',
    path: '/tmp/scratch/demo/sp-0010.md',
  };
  let content = initialContent;
  let mtime = '2026-12-11T10:00:00.000Z';
  let seq = 0;

  const saveItem = vi.fn<ScratchpadClient['saveItem']>(
    async (_slug, _id, input: ScratchSaveInput): Promise<ScratchSaveResult> => {
      seq += 1;
      content = input.content;
      mtime = `2026-12-11T10:00:${String(seq).padStart(2, '0')}.000Z`;
      const nextMeta: ScratchItemMeta = { ...meta, updatedAt: mtime };
      return { item: nextMeta, mtime };
    }
  );

  const client: ScratchpadClient = {
    listItems: vi.fn(async () => [{ ...meta, updatedAt: mtime }]),
    getItem: vi.fn(
      async (): Promise<ScratchItemDetail> => ({
        item: { ...meta, updatedAt: mtime },
        content,
        mtime,
      })
    ),
    saveItem,
    deleteItem: vi.fn(async () => {}),
  };

  return { client, saveItem, getLatestContent: () => content };
}

async function waitForWysiwygReady(container: HTMLElement) {
  await waitFor(() => {
    expect(container.querySelector('.ProseMirror')).not.toBeNull();
  });
}

afterEach(() => {
  cleanup();
});

describe('ScratchpadPanel inline question field interactions', () => {
  it('ticks an inline :check[ ] -> :check[x] and autosaves without touching other fields', async () => {
    const initial = [
      'Approve deploy :check[ ] and keep :choice[staging]{options="dev|staging|prod"}.',
      '',
      'Flag: :input[]{placeholder="flag name"}',
    ].join('\n');
    const fake = makeFakeClient(initial);

    const { container } = render(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        autosaveMs={20}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(container);

    const checkWrap = container.querySelector('[data-testid="scratch-field-check"]');
    expect(checkWrap).not.toBeNull();
    const checkbox = checkWrap?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox?.checked).toBe(false);

    await act(async () => {
      fireEvent.click(checkbox as HTMLInputElement);
    });

    await waitFor(() => {
      expect(fake.saveItem).toHaveBeenCalledTimes(1);
    });

    expect(fake.getLatestContent()).toBe(initial.replace(':check[ ]', ':check[x]'));
  });

  it('toggles a 2-option segmented :choice[]{options="yes|no"} and autosaves', async () => {
    const initial = 'Ship today? :choice[]{options="yes|no"} — confirm :check[x].';
    const fake = makeFakeClient(initial);

    const { container } = render(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        autosaveMs={20}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(container);

    const seg = container.querySelector('[data-testid="scratch-field-choice-segmented"]');
    expect(seg).not.toBeNull();
    const yesBtn = seg?.querySelector<HTMLButtonElement>('button[data-option="yes"]');
    expect(yesBtn).not.toBeNull();

    await act(async () => {
      fireEvent.click(yesBtn as HTMLButtonElement);
    });

    await waitFor(() => {
      expect(fake.saveItem).toHaveBeenCalledTimes(1);
    });

    expect(fake.getLatestContent()).toBe(
      'Ship today? :choice[yes]{options="yes|no"} — confirm :check[x].'
    );
  });

  it('picks an option from a 3+ option :choice select and autosaves', async () => {
    const initial = 'Priority: :choice[]{options="yes|no|later"} for rollout.';
    const fake = makeFakeClient(initial);

    const { container } = render(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        autosaveMs={20}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(container);

    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="scratch-field-choice"] select'
    );
    expect(select).not.toBeNull();
    expect(select?.value).toBe('');

    await act(async () => {
      fireEvent.change(select as HTMLSelectElement, { target: { value: 'later' } });
    });

    await waitFor(() => {
      expect(fake.saveItem).toHaveBeenCalledTimes(1);
    });

    expect(fake.getLatestContent()).toBe(
      'Priority: :choice[later]{options="yes|no|later"} for rollout.'
    );
  });

  it('choosing "other" on :choice lets the user type free text and autosaves it inside brackets', async () => {
    const initial = 'Target env: :choice[staging]{options="dev|staging|prod|other"}.';
    const fake = makeFakeClient(initial);

    const { container } = render(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        autosaveMs={20}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(container);

    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="scratch-field-choice"] select'
    );
    expect(select?.value).toBe('staging');

    await act(async () => {
      fireEvent.change(select as HTMLSelectElement, { target: { value: 'other' } });
    });

    const otherInput = container.querySelector<HTMLInputElement>(
      '[data-testid="scratch-field-choice-other-input"]'
    );
    expect(otherInput).not.toBeNull();

    await act(async () => {
      fireEvent.change(otherInput as HTMLInputElement, { target: { value: 'canary [eu]' } });
    });

    await waitFor(() => {
      expect(fake.getLatestContent()).toBe(
        'Target env: :choice[canary [eu\\]]{options="dev|staging|prod|other"}.'
      );
    });
    expect(fake.saveItem).toHaveBeenCalled();
  });

  it('typing in :input[]{placeholder="..."} writes escaped text into brackets and autosaves', async () => {
    const initial = 'Feature flag :input[]{placeholder="flag name"} beside :check[ ] on same line.';
    const fake = makeFakeClient(initial);

    const { container } = render(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        autosaveMs={20}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(container);

    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="scratch-field-input"] input[type="text"]'
    );
    expect(input).not.toBeNull();
    expect(input?.placeholder).toBe('flag name');

    await act(async () => {
      fireEvent.change(input as HTMLInputElement, { target: { value: 'ff_beta[1]\\test' } });
    });

    await waitFor(() => {
      expect(fake.saveItem).toHaveBeenCalledTimes(1);
    });

    expect(fake.getLatestContent()).toBe(
      'Feature flag :input[ff_beta[1\\]\\\\test]{placeholder="flag name"} beside :check[ ] on same line.'
    );
  });

  it('shows plain directive syntax in Raw mode after editing inline fields in Preview', async () => {
    const initial =
      'Ready? :check[ ] Env: :choice[staging]{options="dev|staging|prod|other"} Note: :input[]{placeholder="flag name"}';
    const fake = makeFakeClient(initial);

    const { container, getByTestId } = render(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        autosaveMs={20}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(container);

    const checkbox = container.querySelector<HTMLInputElement>(
      '[data-testid="scratch-field-check"] input[type="checkbox"]'
    );
    await act(async () => {
      fireEvent.click(checkbox as HTMLInputElement);
    });

    await waitFor(() => {
      expect(fake.saveItem).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      fireEvent.click(getByTestId('scratchpad-mode-raw'));
    });

    const rawEditor = getByTestId('fake-code-editor') as HTMLTextAreaElement;
    expect(rawEditor.value).toBe(
      'Ready? :check[x] Env: :choice[staging]{options="dev|staging|prod|other"} Note: :input[]{placeholder="flag name"}'
    );
  });

  it('pre-populates custom "other" text input on initial load when value is not in predefined options', async () => {
    const initial = 'Target env: :choice[custom-eu]{options="dev|staging|prod|other"}.';
    const fake = makeFakeClient(initial);

    const { container } = render(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        autosaveMs={20}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(container);

    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="scratch-field-choice"] select'
    );
    const otherInput = container.querySelector<HTMLInputElement>(
      '[data-testid="scratch-field-choice-other-input"]'
    );
    expect(select?.value).toBe('other');
    expect(otherInput?.value).toBe('custom-eu');
  });
});
