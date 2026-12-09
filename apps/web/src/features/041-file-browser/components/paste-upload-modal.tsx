'use client';

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { copyText } from '@/features/_platform/clipboard';
import { cn } from '@/lib/utils';
import { Upload } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  type UploadFileError,
  type UploadFileResult,
  uploadFile,
} from '../../../../app/actions/file-actions';
import { formatFileSize } from './recent-feed/feed-card';

const UPLOAD_ERROR_LABELS: Record<UploadFileError, string> = {
  'no-file': 'empty file',
  'too-large': 'file exceeds 250 MB limit',
  security: 'invalid destination path',
  'write-failed': 'could not save file',
  unauthorized: 'sign in required',
  'read-failed': 'could not read file',
};

function formatErrorReason(err: unknown): string {
  if (err instanceof Error) {
    const msg = err.message.trim();
    if (msg.length > 0) {
      return msg.length > 120 ? `${msg.slice(0, 117)}...` : msg;
    }
  }
  return 'upload failed';
}

export interface PasteUploadModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  worktreePath: string;
  /** Injectable server action for tests; defaults to `uploadFile`. */
  uploadFileFn?: (formData: FormData) => Promise<UploadFileResult>;
}

export function PasteUploadModal({
  open,
  onOpenChange,
  slug,
  worktreePath,
  uploadFileFn = uploadFile,
}: PasteUploadModalProps) {
  const [isDragOver, setIsDragOver] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadingLabel, setUploadingLabel] = useState<string | null>(null);
  const uploadingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleUploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const fileArray = Array.from(files);
      if (fileArray.length === 0 || uploadingRef.current) return;

      uploadingRef.current = true;
      setIsUploading(true);
      let anyFailed = false;

      try {
        for (const file of fileArray) {
          const label = `${file.name} (${formatFileSize(file.size)})`;
          setUploadingLabel(label);
          const toastId = toast.loading(`Uploading ${label}...`);

          try {
            const formData = new FormData();
            formData.append('file', file);
            formData.append('worktreePath', worktreePath);
            formData.append('slug', slug);

            const result = await uploadFileFn(formData);

            if (result?.ok && result.filePath) {
              const fullPath = `${worktreePath}/${result.filePath}`;
              toast.success(`Uploaded: ${result.filePath}`, {
                id: toastId,
                action: {
                  label: 'Copy path',
                  onClick: () => {
                    // Was a verbatim copy of the pre-consolidation `useClipboard`
                    // body, silent failure included — the duplication propagated
                    // the bug, not just the code.
                    void copyText(fullPath).then((copied) => {
                      if (!copied) toast.error('Could not copy path');
                    });
                  },
                },
              });
            } else {
              anyFailed = true;
              const reason =
                (result?.error && UPLOAD_ERROR_LABELS[result.error]) ||
                result?.error ||
                'upload failed';
              toast.error(`Failed: ${file.name}: ${reason}`, { id: toastId });
            }
          } catch (err) {
            anyFailed = true;
            toast.error(`Failed: ${file.name}: ${formatErrorReason(err)}`, { id: toastId });
          }
        }
      } finally {
        uploadingRef.current = false;
        setIsUploading(false);
        setUploadingLabel(null);
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
        }
      }

      if (!anyFailed) {
        onOpenChange(false);
      }
    },
    [worktreePath, slug, onOpenChange, uploadFileFn]
  );

  const handleClipboardRead = useCallback(async () => {
    try {
      const items = await navigator.clipboard.read();
      const files: File[] = [];
      for (const item of items) {
        for (const type of item.types) {
          if (type.startsWith('image/') || type === 'application/octet-stream') {
            const blob = await item.getType(type);
            const ext = type.split('/')[1] || 'png';
            const name = `paste-${Date.now()}.${ext}`;
            files.push(new File([blob], name, { type }));
          }
        }
      }
      if (files.length > 0) {
        handleUploadFiles(files);
      } else {
        toast.error('No image found in clipboard');
      }
    } catch {
      toast.error('Could not read clipboard — try "Browse files" instead');
    }
  }, [handleUploadFiles]);

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const files = e.clipboardData?.files;
      if (files && files.length > 0) {
        e.preventDefault();
        handleUploadFiles(files);
      }
    },
    [handleUploadFiles]
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragOver(false);
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) {
        handleUploadFiles(files);
      }
    },
    [handleUploadFiles]
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onPaste={handlePaste}>
        <DialogHeader>
          <DialogTitle>Upload to scratch/paste</DialogTitle>
        </DialogHeader>

        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={cn(
            'flex flex-col items-center justify-center rounded-lg border-2 border-dashed p-8 transition-colors',
            isDragOver ? 'border-primary bg-primary/5' : 'border-muted-foreground/25'
          )}
        >
          {isUploading ? (
            <p className="text-sm text-muted-foreground">
              {uploadingLabel ? `Uploading ${uploadingLabel}...` : 'Uploading...'}
            </p>
          ) : isDragOver ? (
            <>
              <Upload className="mb-3 h-8 w-8 text-primary" />
              <p className="text-sm font-medium">Drop files here</p>
            </>
          ) : (
            <>
              <Upload className="mb-3 h-8 w-8 text-muted-foreground" />
              <p className="text-sm font-medium">Paste, drag, or select files</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Long-press below to paste an image, or browse files
              </p>
              {/* Paste target: long-press → Paste works without HTTPS */}
              <div
                contentEditable
                suppressContentEditableWarning
                onPaste={(e) => {
                  e.preventDefault();
                  const files = e.clipboardData?.files;
                  if (files && files.length > 0) {
                    handleUploadFiles(files);
                  } else {
                    toast.error('No image found — copy an image first');
                  }
                  // Clear any text that got pasted
                  e.currentTarget.textContent = '';
                }}
                className="mt-3 w-full rounded-md border-2 border-dashed px-4 py-3 text-center text-sm text-muted-foreground focus:border-primary focus:outline-none"
                style={{ minHeight: '44px', fontSize: '16px', WebkitUserSelect: 'text' }}
              >
                Tap here, then long-press to paste
              </div>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="mt-3 rounded-md border px-4 py-2 text-sm hover:bg-muted"
              >
                Browse files...
              </button>
            </>
          )}
        </div>

        <p className="text-xs text-muted-foreground">
          Files saved to: <code className="rounded bg-muted px-1">scratch/paste/</code>
        </p>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files) handleUploadFiles(e.target.files);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
