'use client';

/**
 * TerminalClipsPopover — global server-side clips list in the terminal header.
 *
 * Lives inside `TerminalPaneHeader` next to the tmux copy-buffer button so both
 * the floating overlay and the inline split pane share one implementation.
 *
 * Key behaviours:
 * - Fetches `GET /api/clips` (newest first) via an injectable `ClipsClient`.
 * - Each entry shows local date/time (relative time in `title`), optional
 *   `source` label, a read-only selectable `<textarea>` sized to content up to
 *   a max height, a Copy button (`copyText` + toast on failure), and a Delete
 *   button (`DELETE /api/clips/:id`, then refresh).
 * - Live refresh via `useChannelCallback('clips', ...)` on `clip-added` and
 *   `clip-deleted`, plus a manual Refresh button in the popover header.
 * - Textarea selection drags that start inside the popover and release outside
 *   must NOT dismiss the popover.
 * - Pressing Escape while open closes the popover without letting the
 *   terminal overlay's document-level Escape listener close the whole terminal.
 */

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { copyText } from '@/features/_platform/clipboard';
import { useChannelCallback, useOptionalMultiplexedSSE } from '@/lib/sse';
import { Check, ClipboardList, Copy, RefreshCw, Trash2 } from 'lucide-react';
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { toast } from 'sonner';
import {
  CLIPS_SSE_CHANNEL,
  type Clip,
  type ClipsClient,
  defaultClipsClient,
  formatClipLocalTime,
  formatClipRelativeTime,
  isClipsRefreshEvent,
} from '../lib/clips-client';

function sortNewestFirst(clips: readonly Clip[]): Clip[] {
  return [...clips].sort((a, b) => {
    const aMs = Date.parse(a.createdAt);
    const bMs = Date.parse(b.createdAt);
    if (Number.isNaN(aMs) || Number.isNaN(bMs)) return 0;
    return bMs - aMs;
  });
}

const MAX_TEXTAREA_HEIGHT_PX = 160;

export interface TerminalClipsPopoverProps {
  /** Injectable HTTP client for tests; defaults to `defaultClipsClient`. */
  client?: ClipsClient;
  /** Injectable clipboard helper for tests; defaults to `_platform/clipboard`'s `copyText`. */
  copyFn?: (text: string) => Promise<boolean>;
  /** Optional clock override for deterministic relative timestamps in tests. */
  now?: () => number;
}

/**
 * Isolated SSE subscriber so `useChannelCallback` is only invoked when a
 * `MultiplexedSSEProvider` is present in the tree. In the real workspace app
 * the provider always wraps both overlay and split pane; isolated unit tests
 * of `TerminalPaneHeader` that don't mount SSE continue to render cleanly.
 */
function ClipsSSESubscriber({ onRefresh }: { onRefresh: () => void }) {
  useChannelCallback(CLIPS_SSE_CHANNEL, (event) => {
    if (isClipsRefreshEvent(event.type)) {
      onRefresh();
    }
  });
  return null;
}

function ClipTextarea({ text, label }: { text: string; label: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || text.length === 0) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX);
    if (nextHeight > 0) {
      el.style.height = `${nextHeight}px`;
    }
  }, [text]);

  const lineCount = Math.min(Math.max(text.split('\n').length, 1), 8);

  return (
    <textarea
      ref={ref}
      readOnly
      value={text}
      rows={lineCount}
      aria-label={label}
      className="block w-full resize-none overflow-y-auto rounded border bg-muted/40 px-2 py-1.5 font-mono text-xs leading-relaxed text-foreground selection:bg-primary/25 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      style={{ maxHeight: `${MAX_TEXTAREA_HEIGHT_PX}px` }}
    />
  );
}

export function TerminalClipsPopover({
  client = defaultClipsClient,
  copyFn = copyText,
  now = Date.now,
}: TerminalClipsPopoverProps) {
  const hasSSE = useOptionalMultiplexedSSE() !== null;

  const [open, setOpen] = useState(false);
  const [clips, setClips] = useState<Clip[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const openRef = useRef(open);
  openRef.current = open;
  const draggingInsideRef = useRef(false);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const copiedTimerRef = useRef<number | undefined>(undefined);

  const fetchClips = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    try {
      const next = await client.listClips(controller.signal);
      if (seq !== requestSeqRef.current) return;
      setClips(sortNewestFirst(next));
    } catch (err) {
      if (controller.signal.aborted || seq !== requestSeqRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load clips');
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [client]);

  useEffect(() => {
    if (!open) return;
    void fetchClips();
  }, [open, fetchClips]);

  // Clean up any in-flight request or feedback timer on unmount.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // Capture-phase Escape while open: close only the popover and stop propagation
  // before `TerminalOverlayPanel`'s document bubble Escape handler closes the terminal.
  useEffect(() => {
    if (!open) return;
    const handleKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener('keydown', handleKeyDownCapture, true);
    return () => document.removeEventListener('keydown', handleKeyDownCapture, true);
  }, [open]);

  // Clear inside-drag flag once the pointer is released anywhere on the window.
  useEffect(() => {
    if (!open) {
      draggingInsideRef.current = false;
      return;
    }
    const clearDrag = () => {
      draggingInsideRef.current = false;
    };
    window.addEventListener('pointerup', clearDrag, true);
    window.addEventListener('pointercancel', clearDrag, true);
    window.addEventListener('mouseup', clearDrag, true);
    return () => {
      window.removeEventListener('pointerup', clearDrag, true);
      window.removeEventListener('pointercancel', clearDrag, true);
      window.removeEventListener('mouseup', clearDrag, true);
    };
  }, [open]);

  const handleSSERefresh = useCallback(() => {
    if (!openRef.current) return;
    void fetchClips();
  }, [fetchClips]);

  const handleCopy = useCallback(
    async (clip: Clip) => {
      const ok = await copyFn(clip.text);
      if (ok) {
        setCopiedId(clip.id);
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = window.setTimeout(() => {
          setCopiedId((prev) => (prev === clip.id ? null : prev));
        }, 1500);
      } else {
        toast.error('Could not copy to clipboard — select text manually');
      }
    },
    [copyFn]
  );

  const handleDelete = useCallback(
    async (clip: Clip) => {
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.add(clip.id);
        return next;
      });
      try {
        await client.deleteClip(clip.id);
        await fetchClips();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not delete clip');
      } finally {
        setDeletingIds((prev) => {
          const next = new Set(prev);
          next.delete(clip.id);
          return next;
        });
      }
    },
    [client, fetchClips]
  );

  const handleContentPointerDown = useCallback((_event: ReactPointerEvent<HTMLDivElement>) => {
    draggingInsideRef.current = true;
  }, []);

  const preventIfDraggingInside = useCallback((event: Event) => {
    if (draggingInsideRef.current) {
      event.preventDefault();
    }
  }, []);

  const nowMs = now();

  return (
    <>
      {hasSSE ? <ClipsSSESubscriber onRefresh={handleSSERefresh} /> : null}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="rounded-sm p-1 text-muted-foreground hover:text-foreground hover:bg-accent aria-expanded:bg-accent aria-expanded:text-foreground"
            aria-label="Clips"
            title="Clips"
          >
            <ClipboardList className="h-3.5 w-3.5" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className="flex max-h-[min(70vh,28rem)] w-96 max-w-[calc(100vw-2rem)] flex-col p-0"
          onPointerDown={handleContentPointerDown}
          onPointerDownOutside={preventIfDraggingInside}
          onFocusOutside={preventIfDraggingInside}
          onInteractOutside={preventIfDraggingInside}
        >
          <div className="flex shrink-0 items-center justify-between border-b px-3 py-2">
            <span className="text-xs font-medium">Clips</span>
            <button
              type="button"
              onClick={() => void fetchClips()}
              disabled={loading}
              aria-label="Refresh clips"
              title="Refresh clips"
              className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="clips-list">
            {error ? (
              <p className="text-xs text-destructive" role="alert">
                {error}
              </p>
            ) : loading && clips.length === 0 ? (
              <p className="text-xs text-muted-foreground">Loading clips…</p>
            ) : clips.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No clips yet — agents can send text with{' '}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">
                  cg clip &quot;…&quot;
                </code>
                .
              </p>
            ) : (
              <ul className="space-y-3">
                {clips.map((clip) => {
                  const localTime = formatClipLocalTime(clip.createdAt);
                  const relativeTime = formatClipRelativeTime(clip.createdAt, nowMs);
                  const isCopied = copiedId === clip.id;
                  const isDeleting = deletingIds.has(clip.id);

                  return (
                    <li
                      key={clip.id}
                      data-testid="clip-entry"
                      data-clip-id={clip.id}
                      className="space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <time dateTime={clip.createdAt} title={relativeTime} className="shrink-0">
                            {localTime}
                          </time>
                          {clip.source ? (
                            <span
                              className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground/80"
                              title={clip.source}
                            >
                              {clip.source}
                            </span>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => void handleCopy(clip)}
                            aria-label={`Copy clip ${clip.id}`}
                            title="Copy clip"
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            {isCopied ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-500" />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDelete(clip)}
                            disabled={isDeleting}
                            aria-label={`Delete clip ${clip.id}`}
                            title="Delete clip"
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>Delete</span>
                          </button>
                        </div>
                      </div>
                      <ClipTextarea text={clip.text} label={`Clip text ${clip.id}`} />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
}
