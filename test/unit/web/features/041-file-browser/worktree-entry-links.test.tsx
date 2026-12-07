/**
 * @vitest-environment jsdom
 */
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redirectMock = vi.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});
const notFoundMock = vi.fn(() => {
  throw new Error('NEXT_NOT_FOUND');
});
let mockPathname = '/workspaces/my-proj';
let mockSearchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  redirect: (url: string) => redirectMock(url),
  notFound: () => notFoundMock(),
  usePathname: () => mockPathname,
  useSearchParams: () => mockSearchParams,
}));

const mockWorkspaceService = {
  getInfo: vi.fn(),
  list: vi.fn(),
};

vi.mock('../../../../../apps/web/src/lib/bootstrap-singleton', () => ({
  getContainer: () => ({
    resolve: () => mockWorkspaceService,
  }),
}));

vi.mock('../../../../../apps/web/src/lib/worktree-timestamps', () => ({
  getWorktreeTimestamps: vi.fn(async () => new Map()),
}));

vi.mock('../../../../../apps/web/app/actions/workspace-actions', () => ({
  toggleWorktreeStar: vi.fn(),
}));

vi.mock('../../../../../apps/web/src/components/workspaces/workspace-remove-button', () => ({
  WorkspaceRemoveButton: () => null,
}));

vi.mock('@/hooks/use-worktree-activity', () => ({
  useWorktreeActivity: () => ({ activities: [] }),
}));

import { SidebarProvider } from '../../../../../apps/web/src/components/ui/sidebar';

import WorkspaceDetailPage from '../../../../../apps/web/app/(dashboard)/workspaces/[slug]/page';
import WorktreeLandingPage from '../../../../../apps/web/app/(dashboard)/workspaces/[slug]/worktree/page';
import { WorkspaceNav } from '../../../../../apps/web/src/components/workspaces/workspace-nav';

describe('worktree entry links carry terminal=open', () => {
  const originalMatchMedia = window.matchMedia;
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPathname = '/workspaces/my-proj';
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    mockSearchParams = new URLSearchParams();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    window.matchMedia = originalMatchMedia;
  });

  it('/worktree redirect appends terminal=open to the /browser destination', async () => {
    await expect(
      WorktreeLandingPage({
        params: Promise.resolve({ slug: 'my-proj' }),
        searchParams: Promise.resolve({ worktree: '/repos/my-proj-wt' }),
      })
    ).rejects.toThrow(
      'NEXT_REDIRECT:/workspaces/my-proj/browser?worktree=%2Frepos%2Fmy-proj-wt&terminal=open'
    );
  });

  it('WorkspaceDetailPage worktree cards link to /browser with terminal=open', async () => {
    mockWorkspaceService.getInfo.mockResolvedValue({
      name: 'My Proj',
      slug: 'my-proj',
      path: '/repos/my-proj',
      hasGit: true,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      worktrees: [
        { path: '/repos/my-proj', branch: 'main', isDetached: false },
        { path: '/repos/my-proj-wt', branch: 'feat-x', isDetached: false },
      ],
    });
    mockWorkspaceService.list.mockResolvedValue([
      {
        slug: 'my-proj',
        toJSON: () => ({ preferences: { starredWorktrees: [] } }),
      },
    ]);

    const element = await WorkspaceDetailPage({
      params: Promise.resolve({ slug: 'my-proj' }),
      searchParams: Promise.resolve({}),
    });
    render(element);

    const branchLink = screen.getByRole('link', { name: /feat-x/ });
    expect(branchLink.getAttribute('href')).toBe(
      '/workspaces/my-proj/browser?worktree=%2Frepos%2Fmy-proj-wt&terminal=open'
    );
    const overviewLinks = screen.getAllByRole('link', { name: 'Overview' });
    expect(overviewLinks.map((el) => el.getAttribute('href'))).toEqual([
      '/workspaces/my-proj/browser?worktree=%2Frepos%2Fmy-proj&terminal=open',
      '/workspaces/my-proj/browser?worktree=%2Frepos%2Fmy-proj-wt&terminal=open',
    ]);
    const agentsLinks = screen.getAllByRole('link', { name: 'Agents' });
    for (const link of agentsLinks) {
      expect(link.getAttribute('href')).not.toContain('terminal=open');
    }
  });

  it('WorkspaceNav inside a workspace adds terminal=open on browser worktree links only', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        workspaces: [
          {
            slug: 'my-proj',
            name: 'My Proj',
            path: '/repos/my-proj',
            worktrees: [
              { path: '/repos/my-proj', branch: 'main', isDetached: false },
              { path: '/repos/my-proj-wt', branch: 'feat-x', isDetached: false },
            ],
            preferences: { starredWorktrees: [] },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    mockPathname = '/workspaces/my-proj/browser';
    const { unmount } = render(
      <SidebarProvider>
        <WorkspaceNav />
      </SidebarProvider>
    );

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'feat-x' })).toBeTruthy();
    });
    expect(screen.getByRole('link', { name: 'feat-x' }).getAttribute('href')).toBe(
      '/workspaces/my-proj/browser?worktree=%2Frepos%2Fmy-proj-wt&terminal=open'
    );
    unmount();

    // Non-browser subpaths (e.g. /samples) keep their target without terminal=open.
    mockPathname = '/workspaces/my-proj/samples';
    render(
      <SidebarProvider>
        <WorkspaceNav />
      </SidebarProvider>
    );
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'feat-x' })).toBeTruthy();
    });
    expect(screen.getByRole('link', { name: 'feat-x' }).getAttribute('href')).toBe(
      '/workspaces/my-proj/samples?worktree=%2Frepos%2Fmy-proj-wt'
    );
  });
});
