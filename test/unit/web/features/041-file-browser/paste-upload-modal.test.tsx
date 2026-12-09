/**
 * PasteUploadModal — upload failure & recovery tests.
 *
 * Covers the reported PDF upload hang:
 * - When `uploadFile` throws (network drop, server restart, auth redirect), the
 *   loading toast transitions to an error toast, `isUploading` resets, and
 *   subsequent files in the same batch still upload.
 * - When `uploadFile` returns `{ ok: false, error }`, the toast turns to an
 *   error, `isUploading` resets, and the modal stays open so the user can retry.
 * - The loading toast names the file and human-readable size so slow uploads
 *   read as active rather than hung.
 */

import { PasteUploadModal } from '@/features/041-file-browser/components/paste-upload-modal';
import type { UploadFileResult } from '@/features/041-file-browser/services/upload-file';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const toastLoadingMock = vi.fn();
const toastSuccessMock = vi.fn();
const toastErrorMock = vi.fn();

vi.mock('sonner', () => ({
  toast: {
    loading: (...args: unknown[]) => toastLoadingMock(...args),
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args),
  },
}));

vi.mock('../../../../../apps/web/app/actions/file-actions', () => ({
  uploadFile: vi.fn(),
}));

function makeFile(name: string, bytes: number, type = 'application/pdf'): File {
  const file = new File(['x'], name, { type });
  Object.defineProperty(file, 'size', { value: bytes });
  return file;
}

beforeEach(() => {
  let nextId = 0;
  toastLoadingMock.mockReset().mockImplementation(() => `toast-${++nextId}`);
  toastSuccessMock.mockReset();
  toastErrorMock.mockReset();
});

describe('PasteUploadModal', () => {
  it('turns the toast into an error, resets isUploading, and still uploads the next file when uploadFile throws', async () => {
    const onOpenChange = vi.fn();
    const uploadFileFn = vi
      .fn<(formData: FormData) => Promise<UploadFileResult>>()
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce({ ok: true, filePath: 'scratch/paste/20261207T120000.pdf' });

    render(
      <PasteUploadModal
        open
        onOpenChange={onOpenChange}
        slug="demo"
        worktreePath="/repo/worktree"
        uploadFileFn={uploadFileFn}
      />
    );

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const first = makeFile('quarterly-report.pdf', 12 * 1024 * 1024);
    const second = makeFile('appendix.pdf', 512 * 1024);

    fireEvent.change(input, { target: { files: [first, second] } });

    await waitFor(() => {
      expect(uploadFileFn).toHaveBeenCalledTimes(2);
    });

    // Loading toasts include file name and size.
    expect(toastLoadingMock).toHaveBeenNthCalledWith(
      1,
      'Uploading quarterly-report.pdf (12 MB)...'
    );
    expect(toastLoadingMock).toHaveBeenNthCalledWith(2, 'Uploading appendix.pdf (512 KB)...');

    // First toast became an error; second toast became a success.
    expect(toastErrorMock).toHaveBeenCalledWith('Failed: quarterly-report.pdf: Failed to fetch', {
      id: 'toast-1',
    });
    expect(toastSuccessMock).toHaveBeenCalledWith(
      'Uploaded: scratch/paste/20261207T120000.pdf',
      expect.objectContaining({ id: 'toast-2' })
    );

    // isUploading reset so the dropzone / Browse button is usable again, and the modal stayed open because one file failed.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Browse files...' })).toBeTruthy();
    });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('shows an error toast and resets isUploading when uploadFile returns { ok: false, error }', async () => {
    const onOpenChange = vi.fn();
    const uploadFileFn = vi
      .fn<(formData: FormData) => Promise<UploadFileResult>>()
      .mockResolvedValueOnce({ ok: false, error: 'too-large' });

    render(
      <PasteUploadModal
        open
        onOpenChange={onOpenChange}
        slug="demo"
        worktreePath="/repo/worktree"
        uploadFileFn={uploadFileFn}
      />
    );

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const report = makeFile('huge-report.pdf', 300 * 1024 * 1024);

    fireEvent.change(input, { target: { files: [report] } });

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        'Failed: huge-report.pdf: file exceeds 250 MB limit',
        { id: 'toast-1' }
      );
    });

    expect(toastLoadingMock).toHaveBeenCalledWith('Uploading huge-report.pdf (300 MB)...');
    expect(screen.getByRole('button', { name: 'Browse files...' })).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('shows file name and size while in-flight and closes modal when all uploads succeed', async () => {
    let resolveUpload: ((r: UploadFileResult) => void) | undefined;
    const uploadFileFn = vi.fn<(formData: FormData) => Promise<UploadFileResult>>(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        })
    );
    const onOpenChange = vi.fn();

    render(
      <PasteUploadModal
        open
        onOpenChange={onOpenChange}
        slug="demo"
        worktreePath="/repo/worktree"
        uploadFileFn={uploadFileFn}
      />
    );

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const report = makeFile('report.pdf', 4.5 * 1024 * 1024);

    fireEvent.change(input, { target: { files: [report] } });

    expect(await screen.findByText('Uploading report.pdf (4.5 MB)...')).toBeTruthy();
    expect(toastLoadingMock).toHaveBeenCalledWith('Uploading report.pdf (4.5 MB)...');

    resolveUpload?.({ ok: true, filePath: 'scratch/paste/20261207T120001.pdf' });

    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(toastSuccessMock).toHaveBeenCalledWith(
      'Uploaded: scratch/paste/20261207T120001.pdf',
      expect.objectContaining({ id: 'toast-1' })
    );
  });
});
