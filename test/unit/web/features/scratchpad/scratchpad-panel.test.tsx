/**
 * Component + wiring tests for the workspace Scratchpad feature:
 * - Picker lists newest first (title, description, updated time) and selects items
 * - Raw / Preview switch (md and html)
 * - Ticking a markdown checkbox saves `[x]` back with minimal diff (only that box changes)
 * - Debounced autosave PUT with `expectedMtime`
 * - 409 conflict banner: Reload theirs / Keep mine (`force: true`)
 * - SSE live updates: auto-reload when clean, "changed on disk" warning when dirty,
 *   own-save echo suppression (matching mtime), picker refresh on added/deleted
 * - HTML preview renders in blob-URL iframe with `sandbox="allow-scripts"` ONLY
 * - Delete with confirm dialog
 * - Empty state instructions (`cg scratch add --title "…"`)
 * - Relative images/links stay inert and never hit the worktree raw-file API
 * - Oversized / error fallback routes to Raw mode
 * - TerminalPaneHeader Scratchpad button dispatches `scratchpad:toggle`
 * - `useScratchpadToggle` transitions overlay -> Mode B split + ScratchpadPanel,
 *   toggles back to normal file content, and preserves existing split toggle behavior
 *
 * @vitest-environment jsdom
 */

import '@testing-library/jest-dom/vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TooltipProvider } from '@/components/ui/tooltip';
import { FileViewerPanel } from '@/features/041-file-browser/components/file-viewer-panel';
import { TerminalPaneHeader } from '@/features/064-terminal/components/terminal-pane-header';
import type { CodeEditorProps } from '@/features/_platform/viewer';
import { MarkdownWysiwygEditor } from '@/features/_platform/viewer/components/markdown-wysiwyg-editor';
import {
  SCRATCHPAD_SSE_CHANNEL,
  SCRATCHPAD_TOGGLE_EVENT,
  type ScratchItemDetail,
  type ScratchItemMeta,
  type ScratchSaveInput,
  type ScratchSaveResult,
  type ScratchpadClient,
  ScratchpadConflictError,
  ScratchpadPanel,
  useScratchpadToggle,
} from '@/features/scratchpad';
import { MultiplexedSSEProvider } from '@/lib/sse';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, useCallback, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeMultiplexedSSEFactory } from '../../../../fakes';

vi.mock('@/features/064-terminal/components/terminal-theme-select', () => ({
  TerminalThemeSelect: () => <button type="button" aria-label="Terminal color theme" />,
}));

vi.mock('@/features/064-terminal/components/terminal-singleton-provider', () => ({
  useTerminalSingleton: () => ({
    connectionStatus: 'connected',
    sendPrompt: null,
    renameWindow: null,
    resizeMode: false,
    toggleResizeMode: vi.fn(),
    windows: [],
    selectWindow: null,
    newWindow: null,
    moveWindow: null,
  }),
}));

const REPO_ROOT = join(import.meta.dirname, '../../../../..');

/** Plain textarea stand-in for CodeMirror in jsdom tests. */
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

interface StoredItem {
  meta: ScratchItemMeta;
  content: string;
  mtime: string;
}

function makeFakeScratchClient(initial: StoredItem[]) {
  const store = new Map<string, StoredItem>(initial.map((entry) => [entry.meta.id, { ...entry }]));
  let saveCounter = 0;

  const listItems = vi.fn<ScratchpadClient['listItems']>(async () =>
    Array.from(store.values()).map((entry) => ({ ...entry.meta }))
  );

  const getItem = vi.fn<ScratchpadClient['getItem']>(
    async (_slug, id): Promise<ScratchItemDetail> => {
      const entry = store.get(id);
      if (!entry) throw new Error(`Not found: ${id}`);
      return {
        item: { ...entry.meta },
        content: entry.content,
        mtime: entry.mtime,
      };
    }
  );

  const saveItem = vi.fn<ScratchpadClient['saveItem']>(
    async (_slug, id, input: ScratchSaveInput): Promise<ScratchSaveResult> => {
      const entry = store.get(id);
      if (!entry) throw new Error(`Not found: ${id}`);
      if (!input.force && input.expectedMtime !== entry.mtime) {
        throw new ScratchpadConflictError(entry.mtime);
      }
      saveCounter += 1;
      const nextMtime = `2026-12-08T15:00:${String(saveCounter).padStart(2, '0')}.000Z`;
      const nextMeta: ScratchItemMeta = { ...entry.meta, updatedAt: nextMtime };
      store.set(id, { meta: nextMeta, content: input.content, mtime: nextMtime });
      return { item: nextMeta, mtime: nextMtime };
    }
  );

  const deleteItem = vi.fn<ScratchpadClient['deleteItem']>(async (_slug, id) => {
    store.delete(id);
  });

  return {
    client: { listItems, getItem, saveItem, deleteItem } satisfies ScratchpadClient,
    listItems,
    getItem,
    saveItem,
    deleteItem,
    setEntry(entry: StoredItem) {
      store.set(entry.meta.id, { ...entry });
    },
    removeEntry(id: string) {
      store.delete(id);
    },
  };
}

function renderWithSSE(ui: ReactNode, channels: string[] = [SCRATCHPAD_SSE_CHANNEL]) {
  const sse = createFakeMultiplexedSSEFactory();
  const result = render(
    <MultiplexedSSEProvider channels={channels} eventSourceFactory={sse.factory}>
      {ui}
    </MultiplexedSSEProvider>
  );
  return { ...result, sse };
}

function makeItem(
  id: string,
  overrides: Partial<ScratchItemMeta> = {},
  content = '# Hello\n',
  mtime = overrides.updatedAt ?? '2026-12-08T12:00:00.000Z'
): StoredItem {
  return {
    meta: {
      id,
      title: `Item ${id}`,
      format: 'md',
      createdAt: '2026-12-08T10:00:00.000Z',
      updatedAt: mtime,
      path: `/Users/jordan/.chainglass/scratch/demo/${id}.${overrides.format ?? 'md'}`,
      ...overrides,
    },
    content,
    mtime,
  };
}

async function waitForWysiwygReady(container: HTMLElement, budgetMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < budgetMs) {
    if (container.querySelector('[data-testid="md-wysiwyg-root"]')) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('MarkdownWysiwygEditor did not reach ready state');
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:http://localhost/scratch-preview-1');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

describe('ScratchpadPanel', () => {
  it('shows empty state with cg scratch add hint when workspace has no items', async () => {
    const fake = makeFakeScratchClient([]);
    renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    const empty = await screen.findByTestId('scratchpad-empty-state');
    expect(empty.textContent).toContain('cg scratch add --title');
  });

  it('lists items newest-first with title, description, updated time and selects items', async () => {
    const user = userEvent.setup();
    const older = makeItem(
      'sp-0001',
      {
        title: 'Older notes',
        description: 'Early draft plan',
        updatedAt: '2026-12-08T11:00:00.000Z',
      },
      '# Older content'
    );
    const newer = makeItem(
      'sp-0002',
      {
        title: 'Release checklist',
        description: 'Ship blockers for Friday',
        updatedAt: '2026-12-08T14:30:00.000Z',
      },
      '# Newer content'
    );
    // Supply out of order to prove newest-first sorting on the client.
    const fake = makeFakeScratchClient([older, newer]);
    const nowMs = Date.parse('2026-12-08T14:35:00.000Z');

    renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        now={() => nowMs}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    // Newest item is auto-selected.
    await waitFor(() => {
      expect(screen.getByTestId('scratchpad-picker-trigger').textContent).toContain(
        'Release checklist'
      );
    });

    await user.click(screen.getByTestId('scratchpad-picker-trigger'));
    const options = await screen.findAllByTestId('scratchpad-picker-item');
    expect(options).toHaveLength(2);
    expect(options[0].getAttribute('data-item-id')).toBe('sp-0002');
    expect(options[1].getAttribute('data-item-id')).toBe('sp-0001');
    expect(within(options[0]).getByText('Ship blockers for Friday')).toBeTruthy();
    expect(options[0].querySelector('time')?.getAttribute('title')).toBe('5m ago');

    await user.click(options[1]);
    await waitFor(() => {
      expect(fake.getItem).toHaveBeenCalledWith('demo', 'sp-0001');
      expect(screen.getByTestId('scratchpad-picker-trigger').textContent).toContain('Older notes');
    });
  });

  it('switches between Preview and Raw modes and renders markdown in CodeEditor when Raw', async () => {
    const user = userEvent.setup();
    const item = makeItem('sp-0001', { title: 'Notes' }, '# Heading\n\nParagraph text');
    const fake = makeFakeScratchClient([item]);

    const { container } = renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(container);
    expect(screen.getByTestId('scratchpad-md-preview')).toBeInTheDocument();

    await user.click(screen.getByTestId('scratchpad-mode-raw'));
    const rawEditor = (await screen.findByTestId('fake-code-editor')) as HTMLTextAreaElement;
    expect(rawEditor.getAttribute('data-language')).toBe('markdown');
    expect(rawEditor.value).toBe('# Heading\n\nParagraph text');

    await user.click(screen.getByTestId('scratchpad-mode-preview'));
    await waitForWysiwygReady(container);
    expect(container.querySelector('h1')?.textContent).toContain('Heading');
  });

  it('ticking a task-list checkbox autosaves [x] via PUT with expectedMtime and changes only that box', async () => {
    const initialMd = [
      '# Sprint Tasks',
      '',
      '- [ ] Wire scratchpad UI',
      '- [x] Agree on shared contract',
      '- [ ] Run full check suite',
    ].join('\n');
    const initialMtime = '2026-12-08T12:00:00.000Z';
    const item = makeItem('sp-0003', { title: 'Sprint Tasks' }, initialMd, initialMtime);
    const fake = makeFakeScratchClient([item]);

    const { container } = renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        autosaveMs={30}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(container);
    const checkboxes = Array.from(
      container.querySelectorAll<HTMLInputElement>(
        'ul[data-type="taskList"] input[type="checkbox"]'
      )
    );
    expect(checkboxes).toHaveLength(3);
    expect(checkboxes.map((c) => c.checked)).toEqual([false, true, false]);

    await act(async () => {
      checkboxes[0].click();
    });

    await waitFor(() => {
      expect(fake.saveItem).toHaveBeenCalledTimes(1);
    });

    const [savedSlug, savedId, savedInput] = fake.saveItem.mock.calls[0];
    expect(savedSlug).toBe('demo');
    expect(savedId).toBe('sp-0003');
    expect(savedInput.expectedMtime).toBe(initialMtime);
    expect(savedInput.force).toBeUndefined();

    const expectedMd = [
      '# Sprint Tasks',
      '',
      '- [x] Wire scratchpad UI',
      '- [x] Agree on shared contract',
      '- [ ] Run full check suite',
    ].join('\n');
    expect(savedInput.content).toBe(expectedMd);

    // Line-by-line diff: strictly that one checkbox line changed.
    const beforeLines = initialMd.split('\n');
    const afterLines = savedInput.content.split('\n');
    const changed = beforeLines
      .map((line, i) => (line === afterLines[i] ? -1 : i))
      .filter((i) => i !== -1);
    expect(changed).toEqual([2]);
  });

  it('preserves a trailing newline on Preview checkbox save and adds none when original had none', async () => {
    const withNewline = makeItem(
      'sp-0032',
      { title: 'With newline' },
      '- [ ] a\n- [ ] b\n',
      '2026-12-08T12:00:00.000Z'
    );
    const fakeWith = makeFakeScratchClient([withNewline]);

    const first = renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fakeWith.client}
        autosaveMs={30}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(first.container);
    const boxesWith = Array.from(
      first.container.querySelectorAll<HTMLInputElement>(
        'ul[data-type="taskList"] input[type="checkbox"]'
      )
    );
    expect(boxesWith).toHaveLength(2);
    await act(async () => {
      boxesWith[0].click();
    });

    await waitFor(() => {
      expect(fakeWith.saveItem).toHaveBeenCalledTimes(1);
    });
    expect(fakeWith.saveItem.mock.calls[0][2].content).toBe('- [x] a\n- [ ] b\n');
    first.unmount();

    const withoutNewline = makeItem(
      'sp-0033',
      { title: 'Without newline' },
      '- [ ] a\n- [ ] b',
      '2026-12-08T12:00:00.000Z'
    );
    const fakeWithout = makeFakeScratchClient([withoutNewline]);

    const second = renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fakeWithout.client}
        autosaveMs={30}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(second.container);
    const boxesWithout = Array.from(
      second.container.querySelectorAll<HTMLInputElement>(
        'ul[data-type="taskList"] input[type="checkbox"]'
      )
    );
    expect(boxesWithout).toHaveLength(2);
    await act(async () => {
      boxesWithout[0].click();
    });

    await waitFor(() => {
      expect(fakeWithout.saveItem).toHaveBeenCalledTimes(1);
    });
    expect(fakeWithout.saveItem.mock.calls[0][2].content).toBe('- [x] a\n- [ ] b');
  });

  it('shows 409 conflict UI on stale PUT and supports both Keep mine (force: true) and Reload theirs', async () => {
    const user = userEvent.setup();
    const item = makeItem(
      'sp-0004',
      { title: 'Shared Plan' },
      'v1 content',
      '2026-12-08T12:00:00.000Z'
    );
    const fake = makeFakeScratchClient([item]);

    renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        autosaveMs={30}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await screen.findByTestId('scratchpad-md-preview');
    await user.click(screen.getByTestId('scratchpad-mode-raw'));
    const editor = (await screen.findByTestId('fake-code-editor')) as HTMLTextAreaElement;

    // Simulate an external write advancing server mtime before our autosave fires.
    fake.setEntry(
      makeItem(
        'sp-0004',
        { title: 'Shared Plan' },
        'agent version from disk',
        '2026-12-08T12:05:00.000Z'
      )
    );

    fireEvent.change(editor, { target: { value: 'local human edit' } });

    const banner = await screen.findByTestId('scratchpad-conflict-banner');
    expect(banner.textContent).toMatch(/conflict/i);
    expect(fake.saveItem).toHaveBeenCalledWith('demo', 'sp-0004', {
      content: 'local human edit',
      expectedMtime: '2026-12-08T12:00:00.000Z',
    });

    // Keep mine sends force: true and clears the banner.
    await user.click(screen.getByTestId('scratchpad-keep-mine'));
    await waitFor(() => {
      expect(fake.saveItem).toHaveBeenCalledWith('demo', 'sp-0004', {
        content: 'local human edit',
        expectedMtime: '2026-12-08T12:00:00.000Z',
        force: true,
      });
      expect(screen.queryByTestId('scratchpad-conflict-banner')).toBeNull();
    });

    // Trigger a second conflict and verify "Reload theirs" loads server content.
    fake.setEntry(
      makeItem(
        'sp-0004',
        { title: 'Shared Plan' },
        'fresh disk content',
        '2026-12-08T12:10:00.000Z'
      )
    );
    fireEvent.change(editor, { target: { value: 'another local edit' } });
    await screen.findByTestId('scratchpad-conflict-banner');

    await user.click(screen.getByTestId('scratchpad-reload-theirs'));
    await waitFor(() => {
      expect((screen.getByTestId('fake-code-editor') as HTMLTextAreaElement).value).toBe(
        'fresh disk content'
      );
      expect(screen.queryByTestId('scratchpad-conflict-banner')).toBeNull();
    });
  });

  it('reloads on external SSE change when clean, warns when dirty, suppresses own-save echo, and refreshes picker on added/deleted', async () => {
    const user = userEvent.setup();
    const initialMtime = '2026-12-08T12:00:00.000Z';
    const item = makeItem('sp-0005', { title: 'Live Doc' }, 'initial text', initialMtime);
    const fake = makeFakeScratchClient([item]);

    const { sse } = renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        autosaveMs={30}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await screen.findByTestId('scratchpad-md-preview');
    await user.click(screen.getByTestId('scratchpad-mode-raw'));
    await screen.findByTestId('fake-code-editor');

    const getCallsBeforeExternal = fake.getItem.mock.calls.length;

    act(() => sse.simulateOpen());

    // 1. Clean editor + external SSE scratch-changed -> auto-reloads.
    fake.setEntry(
      makeItem('sp-0005', { title: 'Live Doc' }, 'updated by agent', '2026-12-08T12:01:00.000Z')
    );
    act(() => {
      sse.simulateChannelMessage(SCRATCHPAD_SSE_CHANNEL, 'scratch-changed', {
        slug: 'demo',
        id: 'sp-0005',
        mtime: '2026-12-08T12:01:00.000Z',
      });
    });

    await waitFor(() => {
      expect((screen.getByTestId('fake-code-editor') as HTMLTextAreaElement).value).toBe(
        'updated by agent'
      );
    });
    expect(fake.getItem.mock.calls.length).toBeGreaterThan(getCallsBeforeExternal);

    // 2. Own save followed by SSE echo with the exact saved mtime -> suppressed (no reload).
    const editor = screen.getByTestId('fake-code-editor') as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: 'human saved text' } });
    await waitFor(() => {
      expect(fake.saveItem).toHaveBeenCalledTimes(1);
    });
    const savedResult = await fake.saveItem.mock.results[0].value;
    const getCallsAfterSave = fake.getItem.mock.calls.length;
    const listCallsAfterSave = fake.listItems.mock.calls.length;

    act(() => {
      sse.simulateChannelMessage(SCRATCHPAD_SSE_CHANNEL, 'scratch-changed', {
        slug: 'demo',
        id: 'sp-0005',
        mtime: savedResult.mtime,
      });
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(fake.getItem.mock.calls.length).toBe(getCallsAfterSave);
    expect(fake.listItems.mock.calls.length).toBe(listCallsAfterSave);
    expect(screen.queryByTestId('scratchpad-conflict-banner')).toBeNull();

    // 3. Dirty editor + external SSE change -> shows "changed on disk" banner without overwriting draft.
    fireEvent.change(editor, { target: { value: 'unsaved local typing' } });
    fake.setEntry(
      makeItem(
        'sp-0005',
        { title: 'Live Doc' },
        'disk edit while dirty',
        '2026-12-08T12:09:00.000Z'
      )
    );
    act(() => {
      sse.simulateChannelMessage(SCRATCHPAD_SSE_CHANNEL, 'scratch-changed', {
        slug: 'demo',
        id: 'sp-0005',
        mtime: '2026-12-08T12:09:00.000Z',
      });
    });

    const dirtyBanner = await screen.findByTestId('scratchpad-conflict-banner');
    expect(dirtyBanner.textContent).toMatch(/changed on disk/i);
    expect((screen.getByTestId('fake-code-editor') as HTMLTextAreaElement).value).toBe(
      'unsaved local typing'
    );

    // 4. scratch-added and scratch-deleted refresh the picker list.
    const listCallsBeforeAdd = fake.listItems.mock.calls.length;
    fake.setEntry(
      makeItem('sp-0006', { title: 'Added by agent' }, '# New', '2026-12-08T12:12:00.000Z')
    );
    act(() => {
      sse.simulateChannelMessage(SCRATCHPAD_SSE_CHANNEL, 'scratch-added', {
        slug: 'demo',
        id: 'sp-0006',
      });
    });
    await waitFor(() => {
      expect(fake.listItems.mock.calls.length).toBeGreaterThan(listCallsBeforeAdd);
    });

    const listCallsBeforeDelete = fake.listItems.mock.calls.length;
    fake.removeEntry('sp-0006');
    act(() => {
      sse.simulateChannelMessage(SCRATCHPAD_SSE_CHANNEL, 'scratch-deleted', {
        slug: 'demo',
        id: 'sp-0006',
      });
    });
    await waitFor(() => {
      expect(fake.listItems.mock.calls.length).toBeGreaterThan(listCallsBeforeDelete);
    });
  });

  it('renders HTML items in a blob-URL iframe whose sandbox is strictly allow-scripts (never allow-same-origin)', async () => {
    const user = userEvent.setup();
    const htmlDoc =
      '<!doctype html><html><body><h1>Interactive</h1><script>1+1</script></body></html>';
    const item = makeItem('sp-0010', { title: 'Dashboard Mock', format: 'html' }, htmlDoc);
    const fake = makeFakeScratchClient([item]);

    renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    const iframe = (await screen.findByTestId('scratchpad-html-iframe')) as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(iframe.getAttribute('src')).toMatch(/^blob:/);

    // Switching to Raw opens CodeEditor with html language.
    await user.click(screen.getByTestId('scratchpad-mode-raw'));
    const raw = (await screen.findByTestId('fake-code-editor')) as HTMLTextAreaElement;
    expect(raw.getAttribute('data-language')).toBe('html');
    expect(raw.value).toBe(htmlDoc);
  });

  it('deletes the active item after confirmation and advances to the next item', async () => {
    const user = userEvent.setup();
    const first = makeItem(
      'sp-0020',
      { title: 'Keep me', updatedAt: '2026-12-08T11:00:00.000Z' },
      '# Keep'
    );
    const second = makeItem(
      'sp-0021',
      { title: 'Delete me', updatedAt: '2026-12-08T12:00:00.000Z' },
      '# Delete'
    );
    const fake = makeFakeScratchClient([first, second]);

    renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('scratchpad-picker-trigger').textContent).toContain('Delete me');
    });

    await user.click(screen.getByRole('button', { name: 'Delete scratchpad item' }));
    const confirmBtn = await screen.findByTestId('scratchpad-confirm-delete');
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(fake.deleteItem).toHaveBeenCalledWith('demo', 'sp-0021');
      expect(screen.getByTestId('scratchpad-picker-trigger').textContent).toContain('Keep me');
    });
  });

  it('keeps relative images and links inert without routing to the worktree raw-file API', async () => {
    const md = '![diagram](./local-img.png)\n\n[local link](./other.md)\n';
    const item = makeItem('sp-0030', { title: 'Relative assets' }, md);
    const fake = makeFakeScratchClient([item]);

    const { container } = renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={MarkdownWysiwygEditor}
      />
    );

    await waitForWysiwygReady(container);
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toMatch(/^data:image\//);
    expect(img?.getAttribute('src')).not.toContain('/files/raw');
  });

  it('respects rich-editor table warning banner and onFallback -> Raw', async () => {
    const user = userEvent.setup();
    const tableMd = '| A | B |\n|---|---|\n| 1 | 2 |\n';
    const item = makeItem('sp-0031', { title: 'Table doc' }, tableMd);
    const fake = makeFakeScratchClient([item]);

    renderWithSSE(
      <ScratchpadPanel
        slug="demo"
        client={fake.client}
        CodeEditorComponent={FakeCodeEditor}
        MarkdownEditorComponent={({ onFallback }) => (
          <button type="button" data-testid="trigger-fallback" onClick={onFallback}>
            Fallback
          </button>
        )}
      />
    );

    expect(await screen.findByTestId('scratchpad-table-banner')).toBeInTheDocument();

    await user.click(screen.getByTestId('trigger-fallback'));
    expect(await screen.findByTestId('fake-code-editor')).toBeInTheDocument();
  });
});

describe('TerminalPaneHeader Scratchpad button & split-mode wiring', () => {
  it('renders a Scratchpad button in TerminalPaneHeader that dispatches scratchpad:toggle', async () => {
    const user = userEvent.setup();
    const events: Event[] = [];
    const listener = (e: Event) => events.push(e);
    window.addEventListener(SCRATCHPAD_TOGGLE_EVENT, listener);

    try {
      render(
        <TooltipProvider>
          <TerminalPaneHeader sessionName="demo" connectionStatus="connected" />
        </TooltipProvider>
      );

      const btn = screen.getByRole('button', { name: 'Scratchpad' });
      await user.click(btn);
      expect(events).toHaveLength(1);
    } finally {
      window.removeEventListener(SCRATCHPAD_TOGGLE_EVENT, listener);
    }
  });

  it('switches from floating overlay to Mode B split with scratchpad, returns to file content on second press, and keeps existing split toggle working', async () => {
    function SplitScratchpadHarness() {
      const [splitOn, setSplitOn] = useState(false);
      const [overlayOpen, setOverlayOpen] = useState(true);
      const handleSplitToggle = useCallback((next: boolean) => {
        if (next) {
          setOverlayOpen(false);
          setSplitOn(true);
        } else {
          setSplitOn(false);
          setOverlayOpen(true);
        }
      }, []);
      const enterSplit = useCallback(() => handleSplitToggle(true), [handleSplitToggle]);
      const { scratchpadOn, closeScratchpad } = useScratchpadToggle({
        splitOn,
        onEnterSplit: enterSplit,
      });

      const handleSplitToggleFull = useCallback(
        (next: boolean) => {
          handleSplitToggle(next);
          if (!next) closeScratchpad();
        },
        [handleSplitToggle, closeScratchpad]
      );

      return (
        <div>
          <span data-testid="overlay-state">{overlayOpen ? 'open' : 'closed'}</span>
          <span data-testid="split-state">{splitOn ? 'split' : 'single'}</span>
          <span data-testid="main-view">{scratchpadOn ? 'scratchpad' : 'file-viewer'}</span>
          <button
            type="button"
            data-testid="existing-split-toggle"
            onClick={() => handleSplitToggleFull(!splitOn)}
          >
            Toggle split
          </button>
        </div>
      );
    }

    const user = userEvent.setup();
    render(<SplitScratchpadHarness />);

    // Start in Mode A (floating overlay open, not split, file viewer in main)
    expect(screen.getByTestId('overlay-state').textContent).toBe('open');
    expect(screen.getByTestId('split-state').textContent).toBe('single');
    expect(screen.getByTestId('main-view').textContent).toBe('file-viewer');

    // First scratchpad:toggle -> closes float, enters Mode B split, shows scratchpad
    act(() => {
      window.dispatchEvent(new CustomEvent(SCRATCHPAD_TOGGLE_EVENT));
    });
    expect(screen.getByTestId('overlay-state').textContent).toBe('closed');
    expect(screen.getByTestId('split-state').textContent).toBe('split');
    expect(screen.getByTestId('main-view').textContent).toBe('scratchpad');

    // Second scratchpad:toggle -> returns left side to normal file content
    act(() => {
      window.dispatchEvent(new CustomEvent(SCRATCHPAD_TOGGLE_EVENT));
    });
    expect(screen.getByTestId('split-state').textContent).toBe('split');
    expect(screen.getByTestId('main-view').textContent).toBe('file-viewer');

    // Existing split toggle still exits split and reopens overlay as before
    await user.click(screen.getByTestId('existing-split-toggle'));
    expect(screen.getByTestId('split-state').textContent).toBe('single');
    expect(screen.getByTestId('overlay-state').textContent).toBe('open');
    expect(screen.getByTestId('main-view').textContent).toBe('file-viewer');

    // Existing split toggle enters normal file split without turning on scratchpad
    await user.click(screen.getByTestId('existing-split-toggle'));
    expect(screen.getByTestId('split-state').textContent).toBe('split');
    expect(screen.getByTestId('overlay-state').textContent).toBe('closed');
    expect(screen.getByTestId('main-view').textContent).toBe('file-viewer');
  });

  it('selecting a file leaves scratchpad mode to show FileViewerPanel, keeps split on, flushes pending scratchpad edits, and re-toggle brings scratchpad back', async () => {
    const user = userEvent.setup();
    const initialMtime = '2026-12-08T12:00:00.000Z';
    const item = makeItem('sp-0040', { title: 'Working notes' }, 'initial note', initialMtime);
    const fake = makeFakeScratchClient([item]);

    function FileSelectionHarness() {
      const [splitOn, setSplitOn] = useState(false);
      const [selectedFile, setSelectedFile] = useState<string | undefined>('README.md');
      const enterSplit = useCallback(() => setSplitOn(true), []);
      const { scratchpadOn, closeScratchpad } = useScratchpadToggle({
        splitOn,
        onEnterSplit: enterSplit,
        selectedFile,
      });

      return (
        <div>
          <span data-testid="split-state">{splitOn ? 'split' : 'single'}</span>
          <button
            type="button"
            data-testid="select-other-file"
            onClick={() => setSelectedFile('src/app.ts')}
          >
            Select src/app.ts
          </button>
          <div data-testid="left-pane">
            {scratchpadOn ? (
              <ScratchpadPanel
                slug="demo"
                onClose={closeScratchpad}
                client={fake.client}
                autosaveMs={60_000}
                CodeEditorComponent={FakeCodeEditor}
                MarkdownEditorComponent={MarkdownWysiwygEditor}
              />
            ) : selectedFile ? (
              <FileViewerPanel
                filePath={selectedFile}
                content={`// content of ${selectedFile}`}
                language="typescript"
                mtime="1"
                mode="preview"
                onModeChange={() => {}}
                onSave={() => {}}
                onRefresh={() => {}}
              />
            ) : null}
          </div>
        </div>
      );
    }

    renderWithSSE(<FileSelectionHarness />);

    // 1. Toggle scratchpad on -> Mode B split + ScratchpadPanel mounted in left pane.
    act(() => {
      window.dispatchEvent(new CustomEvent(SCRATCHPAD_TOGGLE_EVENT));
    });
    expect(screen.getByTestId('split-state').textContent).toBe('split');
    expect(await screen.findByTestId('scratchpad-panel')).toBeInTheDocument();

    // 2. Make a local edit with a long autosave debounce (60s) so the timer has NOT fired yet.
    await user.click(await screen.findByTestId('scratchpad-mode-raw'));
    const editor = (await screen.findByTestId('fake-code-editor')) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: 'typed right before clicking file' } });
    expect(fake.saveItem).not.toHaveBeenCalled();

    // 3. Select a file (simulating tree click / search / recent feed / link changing ?file=).
    await user.click(screen.getByTestId('select-other-file'));

    // Scratchpad leaves, FileViewerPanel renders the selected file, terminal split stays on.
    await waitFor(() => {
      expect(screen.queryByTestId('scratchpad-panel')).toBeNull();
    });
    expect(screen.getByTestId('split-state').textContent).toBe('split');
    expect(screen.getByTestId('left-pane').textContent).toContain('// content of src/app.ts');

    // Pending scratchpad edit was flushed on leave rather than dropped.
    expect(fake.saveItem).toHaveBeenCalledTimes(1);
    expect(fake.saveItem).toHaveBeenCalledWith('demo', 'sp-0040', {
      content: 'typed right before clicking file',
      expectedMtime: initialMtime,
    });

    // 4. Re-toggling scratchpad brings ScratchpadPanel back with the saved edit intact.
    act(() => {
      window.dispatchEvent(new CustomEvent(SCRATCHPAD_TOGGLE_EVENT));
    });
    expect(screen.getByTestId('split-state').textContent).toBe('split');
    expect(await screen.findByTestId('scratchpad-panel')).toBeInTheDocument();
    await user.click(await screen.findByTestId('scratchpad-mode-raw'));
    await waitFor(() => {
      expect((screen.getByTestId('fake-code-editor') as HTMLTextAreaElement).value).toBe(
        'typed right before clicking file'
      );
    });
  });

  it('subscribes workspace layout to scratchpad SSE channel and wires ScratchpadPanel in BrowserClient', async () => {
    const layout = await readFile(
      join(REPO_ROOT, 'apps/web/app/(dashboard)/workspaces/[slug]/layout.tsx'),
      'utf8'
    );
    const channelList = /WORKSPACE_SSE_CHANNELS\s*=\s*\[([\s\S]*?)\]/.exec(layout)?.[1] ?? '';
    expect(channelList).toContain(`'${SCRATCHPAD_SSE_CHANNEL}'`);

    const browserClient = await readFile(
      join(REPO_ROOT, 'apps/web/app/(dashboard)/workspaces/[slug]/browser/browser-client.tsx'),
      'utf8'
    );
    expect(browserClient).toContain('useScratchpadToggle');
    expect(browserClient).toContain('selectedFile,');
    expect(browserClient).toContain('<ScratchpadPanel');
  });
});
