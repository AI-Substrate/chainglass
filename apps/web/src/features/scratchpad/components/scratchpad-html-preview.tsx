'use client';

/**
 * ScratchpadHtmlPreview — renders self-contained HTML scratch items inside a
 * strictly sandboxed blob-URL iframe (`sandbox="allow-scripts"` ONLY; never
 * `allow-same-origin`). Relative asset URLs are NOT rewritten through the
 * worktree raw-file API — scratch items live outside any repo.
 */

import { useEffect, useState } from 'react';

export interface ScratchpadHtmlPreviewProps {
  html: string;
  title: string;
}

export function ScratchpadHtmlPreview({ html, title }: ScratchpadHtmlPreviewProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    const blob = new Blob([html], { type: 'text/html' });
    const url = URL.createObjectURL(blob);
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [html]);

  if (!blobUrl) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Preparing HTML preview…
      </div>
    );
  }

  return (
    <iframe
      src={blobUrl}
      sandbox="allow-scripts"
      title={title}
      data-testid="scratchpad-html-iframe"
      className="h-full w-full border-0 bg-white"
    />
  );
}
