/**
 * Server-action boundary tests for `uploadFile` in `apps/web/app/actions/file-actions.ts`.
 *
 * Ensures expected failure paths (unauthenticated session, missing/empty file,
 * missing worktreePath, oversized file before arrayBuffer(), arrayBuffer()
 * read error) return `{ ok: false, error }` instead of throwing out of the
 * server action.
 */

import { MAX_UPLOAD_SIZE } from '@/features/041-file-browser/services/upload-file';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireAuthMock = vi.fn();

vi.mock('@/features/063-login/lib/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}));

import { uploadFile } from '../../../../apps/web/app/actions/file-actions';

beforeEach(() => {
  requireAuthMock.mockReset().mockResolvedValue({ user: { name: 'test' } });
});

describe('uploadFile server action', () => {
  it('returns { ok: false, error: "unauthorized" } when requireAuth throws', async () => {
    requireAuthMock.mockRejectedValueOnce(new Error('NEXT_REDIRECT'));
    const formData = new FormData();
    formData.append('file', new File(['hello'], 'report.pdf', { type: 'application/pdf' }));
    formData.append('worktreePath', '/repo/wt');

    const result = await uploadFile(formData);

    expect(result).toEqual({ ok: false, error: 'unauthorized' });
  });

  it('returns { ok: false, error: "too-large" } before calling arrayBuffer on oversized files', async () => {
    const arrayBufferSpy = vi.fn();
    const fakeFile = new File(['x'], 'huge.pdf', { type: 'application/pdf' });
    Object.defineProperty(fakeFile, 'size', { value: MAX_UPLOAD_SIZE + 1 });
    fakeFile.arrayBuffer = arrayBufferSpy;

    const formData = {
      get(key: string) {
        if (key === 'file') return fakeFile;
        if (key === 'worktreePath') return '/repo/wt';
        return null;
      },
    } as unknown as FormData;

    const result = await uploadFile(formData);

    expect(result).toEqual({ ok: false, error: 'too-large' });
    expect(arrayBufferSpy).not.toHaveBeenCalled();
  });

  it('returns { ok: false, error: "read-failed" } when file.arrayBuffer() rejects', async () => {
    const fakeFile = new File(['hello'], 'report.pdf', { type: 'application/pdf' });
    fakeFile.arrayBuffer = vi.fn().mockRejectedValue(new Error('RangeError: allocation failed'));

    const formData = {
      get(key: string) {
        if (key === 'file') return fakeFile;
        if (key === 'worktreePath') return '/repo/wt';
        return null;
      },
    } as unknown as FormData;

    const result = await uploadFile(formData);

    expect(result).toEqual({ ok: false, error: 'read-failed' });
  });

  it('returns { ok: false, error: "security" } when worktreePath is missing', async () => {
    const formData = new FormData();
    formData.append('file', new File(['hello'], 'report.pdf', { type: 'application/pdf' }));

    const result = await uploadFile(formData);

    expect(result).toEqual({ ok: false, error: 'security' });
  });
});
