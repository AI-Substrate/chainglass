/**
 * The scratchpad API sends mtimes as numbers (ms); the panel keeps them as strings. These pin the
 * conversion at the client boundary so live updates from the real server are not silently dropped
 * (the SSE guard used to accept string mtimes only) and saves send the number the API validates.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultScratchpadClient,
  isScratchpadSSEEvent,
  normalizeScratchpadSSEEvent,
} from '../../../../../apps/web/src/features/scratchpad/lib/scratchpad-client';

afterEach(() => vi.unstubAllGlobals());

describe('scratchpad client mtime conversion', () => {
  it('accepts a server SSE event with a numeric mtime and normalises it to a string', () => {
    const wire = {
      type: 'scratch-changed',
      slug: 'ws',
      id: 'sp-0001',
      mtime: 1796696098732.5,
      channel: 'scratchpad',
    };
    expect(isScratchpadSSEEvent(wire)).toBe(true);
    if (!isScratchpadSSEEvent(wire)) return;
    expect(normalizeScratchpadSSEEvent(wire).mtime).toBe('1796696098732.5');
  });

  it('turns GET and PUT mtimes into strings and sends expectedMtime as a number', async () => {
    const calls: { method?: string; body?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        calls.push({ method: init?.method, body: init?.body as string | undefined });
        const body =
          init?.method === 'PUT'
            ? { item: { id: 'sp-0001' }, mtime: 2000 }
            : { item: { id: 'sp-0001' }, content: '- [ ] a', mtime: 1000 };
        return new Response(JSON.stringify(body), { status: 200 });
      })
    );

    const detail = await defaultScratchpadClient.getItem('ws', 'sp-0001');
    expect(detail.mtime).toBe('1000');

    const saved = await defaultScratchpadClient.saveItem('ws', 'sp-0001', {
      content: '- [x] a',
      expectedMtime: detail.mtime,
    });
    expect(saved.mtime).toBe('2000');
    expect(JSON.parse(calls[1].body ?? '{}').expectedMtime).toBe(1000);
  });

  it('reports the server mtime of a 409 conflict as a string', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ serverMtime: 3000 }), { status: 409 }))
    );
    await expect(
      defaultScratchpadClient.saveItem('ws', 'sp-0001', { content: 'x', expectedMtime: '1000' })
    ).rejects.toMatchObject({ serverMtime: '3000' });
  });
});
