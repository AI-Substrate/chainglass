'use client';

/**
 * ScratchpadPanel — Workspace scratchpad viewer/editor hosted in BrowserClient's
 * main slot while scratchpad split mode is active.
 *
 * Features:
 * - Item picker (title, description, updated time; newest first) to switch items
 * - Raw / Preview mode switch
 *   - md Raw: CodeEditor (markdown)
 *   - md Preview: TipTap rich editor (`MarkdownWysiwygEditorLazy` + `WysiwygToolbar`)
 *     with interactive `- [ ]` / `- [x]` checkboxes, size/table fallback (`onFallback`),
 *     and inert relative images/links (never routed to the worktree raw-file API)
 *   - html Raw: CodeEditor (html)
 *   - html Preview: blob-URL iframe with `sandbox="allow-scripts"` ONLY
 * - Autosave (~800ms debounce) via PUT with `expectedMtime`; 409 conflict banner
 *   offering Reload theirs / Keep mine (`force: true`)
 * - Live SSE refresh via `useChannelCallback('scratchpad', …)` with own-save mtime
 *   echo suppression, auto-reload when clean, "changed on disk" banner when dirty,
 *   and picker refresh on added/deleted
 * - Delete (with confirm dialog), manual Refresh, and single-line empty state
 */

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  CodeEditor,
  type CodeEditorProps,
  LinkPopover,
  MarkdownWysiwygEditorLazy,
  type MarkdownWysiwygEditorProps,
  WysiwygToolbar,
  exceedsRichSizeCap,
  hasTables,
} from '@/features/_platform/viewer';
import { useChannelCallback, useOptionalMultiplexedSSE } from '@/lib/sse';
import type { Editor } from '@tiptap/react';
import {
  AlertTriangle,
  ChevronDown,
  Code2,
  Eye,
  FileCode2,
  FileText,
  NotebookPen,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  type ComponentType,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  SCRATCHPAD_SSE_CHANNEL,
  type ScratchItemMeta,
  type ScratchpadClient,
  ScratchpadConflictError,
  type ScratchpadSSEEvent,
  defaultScratchpadClient,
  formatScratchLocalTime,
  formatScratchRelativeTime,
  isRelativeUrl,
  isScratchpadSSEEvent,
  normalizeScratchpadSSEEvent,
  resolveScratchImageUrl,
  sortScratchItemsNewestFirst,
} from '../lib/scratchpad-client';
import { ScratchpadHtmlPreview } from './scratchpad-html-preview';

export type ScratchViewMode = 'preview' | 'raw';

export const SCRATCHPAD_AUTOSAVE_DEBOUNCE_MS = 800;

export interface ScratchpadPanelProps {
  /** Workspace slug owning this scratchpad. */
  slug: string;
  /** Optional close handler (returns BrowserClient's main slot to normal file view). */
  onClose?: () => void;
  /** Injectable API client for tests; defaults to `defaultScratchpadClient`. */
  client?: ScratchpadClient;
  /** Autosave debounce override (ms); defaults to 800ms. */
  autosaveMs?: number;
  /** Optional clock override for deterministic relative timestamps in tests. */
  now?: () => number;
  /** Optional CodeEditor override for jsdom component tests. */
  CodeEditorComponent?: ComponentType<CodeEditorProps>;
  /** Optional MarkdownWysiwygEditor override for tests; defaults to `MarkdownWysiwygEditorLazy`. */
  MarkdownEditorComponent?: ComponentType<MarkdownWysiwygEditorProps>;
}

interface ConflictState {
  kind: 'save-conflict' | 'disk-changed';
  serverMtime?: string;
}

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

/**
 * Isolated SSE subscriber so `useChannelCallback` is only invoked when a
 * `MultiplexedSSEProvider` is present in the tree.
 */
function ScratchpadSSESubscriber({
  onEvent,
}: {
  onEvent: (event: ScratchpadSSEEvent) => void;
}) {
  useChannelCallback(SCRATCHPAD_SSE_CHANNEL, (msg) => {
    // Support both flat payloads (`{ type, slug, id, mtime }` broadcast via
    // sseManager.broadcast('scratchpad', ...)) and wrapped `{ data: ... }`.
    if (isScratchpadSSEEvent(msg)) {
      onEvent(normalizeScratchpadSSEEvent(msg));
      return;
    }
    if ('data' in msg && isScratchpadSSEEvent(msg.data)) {
      onEvent(normalizeScratchpadSSEEvent(msg.data));
    }
  });
  return null;
}

export function ScratchpadPanel({
  slug,
  onClose,
  client = defaultScratchpadClient,
  autosaveMs = SCRATCHPAD_AUTOSAVE_DEBOUNCE_MS,
  now = Date.now,
  CodeEditorComponent = CodeEditor,
  MarkdownEditorComponent = MarkdownWysiwygEditorLazy,
}: ScratchpadPanelProps) {
  const hasSSE = useOptionalMultiplexedSSE() !== null;

  const [items, setItems] = useState<ScratchItemMeta[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeItem, setActiveItem] = useState<ScratchItemMeta | null>(null);
  const [itemLoading, setItemLoading] = useState(false);
  const [itemError, setItemError] = useState<string | null>(null);

  const [serverContent, setServerContent] = useState('');
  const [draftContent, setDraftContent] = useState('');
  const [mtime, setMtime] = useState('');
  const [mode, setMode] = useState<ScratchViewMode>('preview');

  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [tableBannerDismissed, setTableBannerDismissed] = useState(false);

  // Rich editor state (mirrors FileViewerPanel)
  const [richEditor, setRichEditor] = useState<Editor | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const linkButtonRef = useRef<HTMLButtonElement>(null);

  // Refs for race-safe async / SSE handlers
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;
  const isDirtyRef = useRef(false);
  const isDirty = activeItem !== null && draftContent !== serverContent;
  isDirtyRef.current = isDirty;
  const mtimeRef = useRef(mtime);
  mtimeRef.current = mtime;
  const draftContentRef = useRef(draftContent);
  draftContentRef.current = draftContent;
  const activeItemIdRef = useRef<string | null>(null);
  activeItemIdRef.current = activeItem?.id ?? null;
  const conflictRef = useRef<ConflictState | null>(conflict);
  conflictRef.current = conflict;
  const clientRef = useRef(client);
  clientRef.current = client;
  const slugRef = useRef(slug);
  slugRef.current = slug;
  const unmountedRef = useRef(false);
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveInFlightRef = useRef(false);
  const [saveRetryTick, setSaveRetryTick] = useState(0);
  // Track our own recently saved mtimes per item id to suppress SSE echoes.
  const ownSavedMtimesRef = useRef<Map<string, Set<string>>>(new Map());
  const loadListSeqRef = useRef(0);
  const loadItemSeqRef = useRef(0);

  const recordOwnSaveMtime = useCallback((id: string, savedMtime: string) => {
    if (!savedMtime) return;
    let set = ownSavedMtimesRef.current.get(id);
    if (!set) {
      set = new Set();
      ownSavedMtimesRef.current.set(id, set);
    }
    set.add(savedMtime);
    // Keep bounded so a long-lived session never accumulates unbounded entries.
    if (set.size > 20) {
      const first = set.values().next().value;
      if (first !== undefined) set.delete(first);
    }
  }, []);

  const clearAutosaveTimer = useCallback(() => {
    if (autosaveTimerRef.current !== null) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }, []);

  const loadItem = useCallback(
    async (id: string) => {
      const seq = ++loadItemSeqRef.current;
      clearAutosaveTimer();
      setItemLoading(true);
      setItemError(null);
      try {
        const detail = await client.getItem(slug, id);
        if (seq !== loadItemSeqRef.current) return;
        setActiveItem(detail.item);
        setServerContent(detail.content);
        setDraftContent(detail.content);
        setMtime(detail.mtime);
        setConflict(null);
        setSaveError(null);
        setSaveStatus('idle');
        setTableBannerDismissed(false);
        // Oversized markdown documents cannot mount in Rich mode; land directly in Raw.
        if (detail.item.format === 'md' && exceedsRichSizeCap(detail.content)) {
          setMode('raw');
        }
      } catch (err) {
        if (seq !== loadItemSeqRef.current) return;
        setItemError(err instanceof Error ? err.message : 'Failed to load scratch item');
      } finally {
        if (seq === loadItemSeqRef.current) {
          setItemLoading(false);
        }
      }
    },
    [client, slug, clearAutosaveTimer]
  );

  const loadList = useCallback(
    async (options?: { selectId?: string | null; keepSelection?: boolean }) => {
      const seq = ++loadListSeqRef.current;
      setListLoading(true);
      setListError(null);
      try {
        const raw = await client.listItems(slug);
        if (seq !== loadListSeqRef.current) return;
        const sorted = sortScratchItemsNewestFirst(raw);
        setItems(sorted);

        const currentId = selectedIdRef.current;
        let nextId: string | null = null;
        if (options?.selectId !== undefined) {
          nextId = sorted.some((it) => it.id === options.selectId)
            ? options.selectId
            : (sorted[0]?.id ?? null);
        } else if (
          options?.keepSelection !== false &&
          currentId &&
          sorted.some((it) => it.id === currentId)
        ) {
          nextId = currentId;
        } else {
          nextId = sorted[0]?.id ?? null;
        }

        if (nextId !== currentId) {
          setSelectedId(nextId);
          if (nextId === null) {
            clearAutosaveTimer();
            setActiveItem(null);
            setServerContent('');
            setDraftContent('');
            setMtime('');
            setConflict(null);
            setSaveStatus('idle');
          }
        } else if (nextId !== null) {
          // Keep active item metadata (title/description/updatedAt) in sync with refreshed list.
          const updatedMeta = sorted.find((it) => it.id === nextId);
          if (updatedMeta) {
            setActiveItem((prev) => (prev && prev.id === nextId ? updatedMeta : prev));
          }
        }
      } catch (err) {
        if (seq !== loadListSeqRef.current) return;
        setListError(err instanceof Error ? err.message : 'Failed to load scratchpad');
      } finally {
        if (seq === loadListSeqRef.current) {
          setListLoading(false);
        }
      }
    },
    [client, slug, clearAutosaveTimer]
  );
  // Initial load + reload when workspace slug (embedded in loadList) changes
  useEffect(() => {
    setSelectedId(null);
    setActiveItem(null);
    setServerContent('');
    setDraftContent('');
    setMtime('');
    setConflict(null);
    ownSavedMtimesRef.current.clear();
    void loadList({ keepSelection: false });
  }, [loadList]);

  // Fetch selected item whenever selectedId changes
  useEffect(() => {
    if (!selectedId) return;
    void loadItem(selectedId);
  }, [selectedId, loadItem]);

  // Flush any pending unsaved edits on unmount so leaving scratchpad mode (e.g.
  // selecting a file in the tree or toggling off) never drops recent typing.
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      const hadPendingTimer = autosaveTimerRef.current !== null;
      clearAutosaveTimer();
      const id = activeItemIdRef.current;
      if (
        id &&
        isDirtyRef.current &&
        conflictRef.current === null &&
        (hadPendingTimer || !saveInFlightRef.current)
      ) {
        void clientRef.current
          .saveItem(slugRef.current, id, {
            content: draftContentRef.current,
            expectedMtime: mtimeRef.current,
          })
          .catch(() => {
            // Best-effort flush on unmount — panel is already leaving the tree.
          });
      }
    };
  }, [clearAutosaveTimer]);
  const performSave = useCallback(
    async (
      id: string,
      contentToSave: string,
      expectedMtime: string,
      options?: { force?: boolean }
    ) => {
      if (saveInFlightRef.current) return;
      saveInFlightRef.current = true;
      setSaveStatus('saving');
      setSaveError(null);
      try {
        const result = await client.saveItem(slug, id, {
          content: contentToSave,
          expectedMtime,
          ...(options?.force ? { force: true } : {}),
        });
        recordOwnSaveMtime(id, result.mtime);
        if (unmountedRef.current || selectedIdRef.current !== id) return;
        setMtime(result.mtime);
        setServerContent(contentToSave);
        setActiveItem(result.item);
        setItems((prev) =>
          sortScratchItemsNewestFirst(
            prev.some((it) => it.id === result.item.id)
              ? prev.map((it) => (it.id === result.item.id ? result.item : it))
              : [result.item, ...prev]
          )
        );
        setConflict(null);
        setSaveStatus('saved');
      } catch (err) {
        if (unmountedRef.current || selectedIdRef.current !== id) return;
        if (err instanceof ScratchpadConflictError) {
          setConflict({ kind: 'save-conflict', serverMtime: err.serverMtime });
          setSaveStatus('idle');
          return;
        }
        setSaveStatus('error');
        setSaveError(err instanceof Error ? err.message : 'Failed to save scratch item');
      } finally {
        saveInFlightRef.current = false;
        // If the user typed again while the PUT was in flight, reschedule autosave
        // so the newer edits are not stranded.
        if (
          !unmountedRef.current &&
          selectedIdRef.current === id &&
          draftContentRef.current !== contentToSave
        ) {
          setSaveRetryTick((t) => t + 1);
        }
      }
    },
    [client, slug, recordOwnSaveMtime]
  );

  // Debounced autosave when draft diverges from serverContent (paused while conflict banner is active)
  // biome-ignore lint/correctness/useExhaustiveDependencies: saveRetryTick intentionally reschedules after an in-flight save finishes
  useEffect(() => {
    clearAutosaveTimer();
    if (!activeItem || !isDirty || conflict !== null) return;

    const targetId = activeItem.id;
    const contentSnapshot = draftContent;
    const expectedMtime = mtime;

    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      void performSave(targetId, contentSnapshot, expectedMtime);
    }, autosaveMs);

    return () => clearAutosaveTimer();
  }, [
    activeItem,
    isDirty,
    conflict,
    draftContent,
    mtime,
    autosaveMs,
    performSave,
    clearAutosaveTimer,
    saveRetryTick,
  ]);

  const handleContentChange = useCallback((next: string) => {
    setDraftContent(next);
    setSaveStatus((prev) => (prev === 'saved' ? 'idle' : prev));
    setSaveError(null);
  }, []);

  const handleReloadTheirs = useCallback(() => {
    if (!selectedId) return;
    clearAutosaveTimer();
    setConflict(null);
    void loadItem(selectedId);
  }, [selectedId, clearAutosaveTimer, loadItem]);

  const handleKeepMineForce = useCallback(() => {
    if (!activeItem) return;
    clearAutosaveTimer();
    void performSave(activeItem.id, draftContentRef.current, mtimeRef.current, { force: true });
  }, [activeItem, clearAutosaveTimer, performSave]);

  const handleRefresh = useCallback(() => {
    void loadList({ keepSelection: true });
    if (selectedIdRef.current) {
      void loadItem(selectedIdRef.current);
    }
  }, [loadList, loadItem]);

  const handleDeleteConfirm = useCallback(async () => {
    if (!activeItem || deleting) return;
    const idToDelete = activeItem.id;
    setDeleting(true);
    clearAutosaveTimer();
    try {
      await client.deleteItem(slug, idToDelete);
      setDeleteDialogOpen(false);
      setItems((prev) => {
        const remaining = prev.filter((it) => it.id !== idToDelete);
        const nextId = remaining[0]?.id ?? null;
        setSelectedId(nextId);
        if (nextId === null) {
          setActiveItem(null);
          setServerContent('');
          setDraftContent('');
          setMtime('');
          setConflict(null);
          setSaveStatus('idle');
        }
        return remaining;
      });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to delete scratch item');
    } finally {
      setDeleting(false);
    }
  }, [activeItem, deleting, clearAutosaveTimer, client, slug]);

  // Live updates over the multiplexed `scratchpad` SSE channel
  const handleSSEEvent = useCallback(
    (event: ScratchpadSSEEvent) => {
      if (event.slug !== slug) return;

      if (event.type === 'scratch-added' || event.type === 'scratch-deleted') {
        void loadList({ keepSelection: true });
        return;
      }

      if (event.type === 'scratch-changed') {
        // Suppress echoes of our own saves by comparing mtime.
        const knownMtimes = ownSavedMtimesRef.current.get(event.id);
        if (event.mtime && (event.mtime === mtimeRef.current || knownMtimes?.has(event.mtime))) {
          return;
        }

        // Refresh list metadata (updatedAt / ordering / title).
        void loadList({ keepSelection: true });

        if (event.id !== selectedIdRef.current) return;

        if (!isDirtyRef.current) {
          void loadItem(event.id);
        } else {
          clearAutosaveTimer();
          setConflict({ kind: 'disk-changed', serverMtime: event.mtime });
        }
      }
    },
    [slug, loadList, loadItem, clearAutosaveTimer]
  );

  // Markdown preview guards: size cap + table warning + inert relative links
  const isMarkdown = activeItem?.format === 'md';
  const richDisabled = useMemo(
    () => Boolean(isMarkdown && exceedsRichSizeCap(draftContent)),
    [isMarkdown, draftContent]
  );
  const tableBannerVisible =
    isMarkdown && mode === 'preview' && hasTables(draftContent) && !tableBannerDismissed;

  const handleOpenLinkDialog = useCallback(() => {
    setLinkOpen(true);
  }, []);

  const handleRichFallback = useCallback(() => {
    setMode('raw');
  }, []);

  // Keep relative links inert inside scratch markdown preview so clicks never
  // navigate into worktree routes or trigger raw-file fetches.
  const handleMarkdownClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href') ?? '';
    if (isRelativeUrl(href)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, []);

  const nowMs = now();

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="scratchpad-panel">
      {hasSSE ? <ScratchpadSSESubscriber onEvent={handleSSEEvent} /> : null}

      {/* Top toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted/30 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <NotebookPen className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label="Select scratchpad item"
                aria-expanded={pickerOpen}
                data-testid="scratchpad-picker-trigger"
                className="flex max-w-[280px] items-center gap-1.5 rounded-md border bg-background px-2.5 py-1 text-left text-xs font-medium text-foreground hover:bg-accent"
              >
                <span className="truncate">
                  {activeItem ? activeItem.title : listLoading ? 'Loading…' : 'Scratchpad (empty)'}
                </span>
                {activeItem ? (
                  <span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
                    {activeItem.format}
                  </span>
                ) : null}
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-80 p-1" data-testid="scratchpad-picker-list">
              {items.length === 0 ? (
                <p className="px-2 py-3 text-xs text-muted-foreground">No scratchpad items yet.</p>
              ) : (
                <ul className="max-h-72 space-y-0.5 overflow-y-auto" aria-label="Scratchpad items">
                  {items.map((item) => {
                    const isSelected = item.id === selectedId;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          aria-current={isSelected ? 'true' : undefined}
                          data-testid="scratchpad-picker-item"
                          data-item-id={item.id}
                          onClick={() => {
                            setPickerOpen(false);
                            if (item.id !== selectedId) {
                              setSelectedId(item.id);
                            }
                          }}
                          className={`flex w-full flex-col gap-0.5 rounded px-2 py-1.5 text-left transition-colors hover:bg-accent ${
                            isSelected ? 'bg-accent text-accent-foreground' : ''
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium">
                              {item.format === 'html' ? (
                                <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                              ) : (
                                <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                              )}
                              <span className="truncate">{item.title}</span>
                            </span>
                            <time
                              dateTime={item.updatedAt}
                              title={formatScratchRelativeTime(item.updatedAt, nowMs)}
                              className="shrink-0 text-[10px] tabular-nums text-muted-foreground"
                            >
                              {formatScratchLocalTime(item.updatedAt)}
                            </time>
                          </div>
                          {item.description ? (
                            <span className="line-clamp-2 text-[11px] text-muted-foreground">
                              {item.description}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </PopoverContent>
          </Popover>

          {activeItem ? (
            <span
              className="hidden text-[11px] text-muted-foreground sm:inline"
              data-testid="scratchpad-save-status"
            >
              {saveStatus === 'saving'
                ? 'Saving…'
                : saveStatus === 'saved'
                  ? 'Saved'
                  : saveStatus === 'error'
                    ? 'Save failed'
                    : isDirty
                      ? 'Unsaved changes'
                      : ''}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {activeItem ? (
            <fieldset
              className="flex items-center rounded-md border bg-background p-0.5"
              aria-label="Scratchpad view mode"
            >
              <button
                type="button"
                onClick={() => setMode('preview')}
                disabled={isMarkdown && richDisabled}
                title={
                  isMarkdown && richDisabled
                    ? 'Document exceeds Rich mode size limit — use Raw'
                    : 'Preview'
                }
                aria-pressed={mode === 'preview'}
                data-testid="scratchpad-mode-preview"
                className={`flex items-center gap-1 rounded px-2 py-0.5 text-xs transition-colors ${
                  mode === 'preview'
                    ? 'bg-accent font-medium text-accent-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                } disabled:cursor-not-allowed disabled:opacity-50`}
              >
                <Eye className="h-3.5 w-3.5" />
                Preview
              </button>
              <button
                type="button"
                onClick={() => setMode('raw')}
                aria-pressed={mode === 'raw'}
                data-testid="scratchpad-mode-raw"
                className={`flex items-center gap-1 rounded px-2 py-0.5 text-xs transition-colors ${
                  mode === 'raw'
                    ? 'bg-accent font-medium text-accent-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Code2 className="h-3.5 w-3.5" />
                Raw
              </button>
            </fieldset>
          ) : null}

          <button
            type="button"
            onClick={handleRefresh}
            aria-label="Refresh scratchpad"
            title="Refresh scratchpad"
            className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          {activeItem ? (
            <button
              type="button"
              onClick={() => setDeleteDialogOpen(true)}
              aria-label="Delete scratchpad item"
              title="Delete scratchpad item"
              className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          ) : null}

          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close scratchpad"
              title="Close scratchpad"
              className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>
      </div>

      {/* Conflict / external-change banner */}
      {conflict ? (
        <div
          role="alert"
          data-testid="scratchpad-conflict-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950/60 dark:text-amber-200"
        >
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            {conflict.kind === 'save-conflict'
              ? 'Save conflict — this item changed on disk since you loaded it.'
              : 'This item changed on disk while you have unsaved edits.'}
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleReloadTheirs}
              data-testid="scratchpad-reload-theirs"
              className="h-6 px-2 text-xs"
            >
              Reload theirs
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={handleKeepMineForce}
              data-testid="scratchpad-keep-mine"
              className="h-6 px-2 text-xs"
            >
              Keep mine
            </Button>
          </div>
        </div>
      ) : null}

      {/* Table-warning banner for markdown rich mode */}
      {tableBannerVisible ? (
        <div
          data-testid="scratchpad-table-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b bg-blue-50 px-3 py-1.5 text-xs text-blue-800 dark:bg-blue-950/50 dark:text-blue-200"
        >
          <span>
            This document contains Markdown tables — switch to Raw mode if you need to edit table
            structure directly.
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setMode('raw')}
              className="rounded bg-blue-100 px-2 py-0.5 text-xs hover:bg-blue-200 dark:bg-blue-900 dark:hover:bg-blue-800"
            >
              Switch to Raw
            </button>
            <button
              type="button"
              onClick={() => setTableBannerDismissed(true)}
              aria-label="Dismiss table warning"
              className="rounded p-0.5 hover:bg-blue-100 dark:hover:bg-blue-900"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      ) : null}

      {/* Error banner */}
      {listError || itemError || saveError ? (
        <div
          role="alert"
          data-testid="scratchpad-error-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
        >
          <span>{listError ?? itemError ?? saveError}</span>
          <button
            type="button"
            onClick={() => {
              setListError(null);
              setItemError(null);
              setSaveError(null);
            }}
            aria-label="Dismiss error"
            className="rounded p-0.5 hover:bg-destructive/15"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ) : null}

      {/* Main body */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {listLoading && items.length === 0 ? (
          <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
            Loading scratchpad…
          </div>
        ) : items.length === 0 ? (
          <div
            className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground"
            data-testid="scratchpad-empty-state"
          >
            <p>
              Ask an agent to run{' '}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
                cg scratch add --title &quot;…&quot;
              </code>{' '}
              to create a scratchpad item.
            </p>
          </div>
        ) : itemLoading && !activeItem ? (
          <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
            Loading item…
          </div>
        ) : activeItem ? (
          activeItem.format === 'html' ? (
            mode === 'preview' ? (
              <div className="min-h-0 flex-1 overflow-hidden">
                <ScratchpadHtmlPreview html={draftContent} title={activeItem.title} />
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-auto" data-testid="scratchpad-raw-editor">
                <CodeEditorComponent
                  key={activeItem.id}
                  value={draftContent}
                  language="html"
                  onChange={handleContentChange}
                />
              </div>
            )
          ) : mode === 'raw' ? (
            <div className="min-h-0 flex-1 overflow-auto" data-testid="scratchpad-raw-editor">
              <CodeEditorComponent
                key={activeItem.id}
                value={draftContent}
                language="markdown"
                onChange={handleContentChange}
              />
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              <WysiwygToolbar
                editor={richEditor}
                onOpenLinkDialog={handleOpenLinkDialog}
                linkButtonRef={linkButtonRef}
              />
              <div
                className="md-wysiwyg-editor-mount min-h-0 flex-1 overflow-auto p-4"
                data-testid="scratchpad-md-preview"
                onClickCapture={handleMarkdownClickCapture}
              >
                <MarkdownEditorComponent
                  key={activeItem.id}
                  value={draftContent}
                  onChange={handleContentChange}
                  imageUrlResolver={resolveScratchImageUrl}
                  currentFilePath={activeItem.id}
                  onEditorReady={setRichEditor}
                  onOpenLinkDialog={handleOpenLinkDialog}
                  onFallback={handleRichFallback}
                />
              </div>
              <LinkPopover
                editor={richEditor}
                open={linkOpen}
                onOpenChange={setLinkOpen}
                anchorRef={linkButtonRef}
              />
            </div>
          )
        ) : null}
      </div>

      {/* Delete confirmation dialog */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete scratchpad item?</DialogTitle>
            <DialogDescription>
              This permanently removes &ldquo;{activeItem?.title}&rdquo; from this workspace&apos;s
              scratchpad.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDeleteDialogOpen(false)}
              disabled={deleting}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void handleDeleteConfirm()}
              disabled={deleting}
              data-testid="scratchpad-confirm-delete"
            >
              {deleting ? 'Deleting…' : 'Delete'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
