'use client';

/**
 * useScratchpadToggle — coordinates the window-level `scratchpad:toggle` event
 * (dispatched by TerminalPaneHeader from either the floating overlay or the
 * inline split pane) with BrowserClient's `splitOn` state.
 *
 * Transitions on `scratchpad:toggle`:
 * - Not in scratchpad+split -> enter inline split (Mode B) and show ScratchpadPanel in `main`.
 * - Already in scratchpad+split -> exit scratchpad mode, restoring normal `main` content
 *   while leaving the inline split active.
 */

import { useCallback, useEffect, useState } from 'react';
import { SCRATCHPAD_TOGGLE_EVENT } from '../lib/scratchpad-client';

export interface UseScratchpadToggleOptions {
  splitOn: boolean;
  onEnterSplit: () => void;
}

export interface UseScratchpadToggleReturn {
  scratchpadOn: boolean;
  setScratchpadOn: (next: boolean) => void;
  closeScratchpad: () => void;
}

export function useScratchpadToggle({
  splitOn,
  onEnterSplit,
}: UseScratchpadToggleOptions): UseScratchpadToggleReturn {
  const [scratchpadOn, setScratchpadOn] = useState(false);

  const closeScratchpad = useCallback(() => {
    setScratchpadOn(false);
  }, []);

  useEffect(() => {
    const handleToggle = () => {
      if (scratchpadOn && splitOn) {
        setScratchpadOn(false);
        return;
      }
      if (!splitOn) {
        onEnterSplit();
      }
      setScratchpadOn(true);
    };

    window.addEventListener(SCRATCHPAD_TOGGLE_EVENT, handleToggle);
    return () => {
      window.removeEventListener(SCRATCHPAD_TOGGLE_EVENT, handleToggle);
    };
  }, [scratchpadOn, splitOn, onEnterSplit]);

  return { scratchpadOn, setScratchpadOn, closeScratchpad };
}
