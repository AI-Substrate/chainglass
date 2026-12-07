/**
 * Workspace Detail Page - /workspaces/[slug]
 *
 * Part of Plan 014: Workspaces - Phase 6: Web UI
 *
 * Server component that shows workspace info and worktree list.
 */

import { WORKSPACE_DI_TOKENS } from '@chainglass/shared';
import type { IWorkspaceService } from '@chainglass/workflow';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bot,
  FileText,
  FolderOpen,
  GitBranch,
  LayoutDashboard,
  Star,
} from 'lucide-react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { WorkspaceRemoveButton } from '../../../../src/components/workspaces/workspace-remove-button';
import { getContainer } from '../../../../src/lib/bootstrap-singleton';
import {
  type WorktreeSortKey,
  defaultDirForKey,
  parseSortDir,
  parseSortKey,
  sortWorktreesBy,
} from '../../../../src/lib/sort-worktrees';
import { getWorktreeTimestamps } from '../../../../src/lib/worktree-timestamps';
import { toggleWorktreeStar } from '../../../actions/workspace-actions';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{
    slug: string;
  }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function WorkspaceDetailPage({ params, searchParams }: PageProps) {
  const { slug } = await params;
  const sp = await searchParams;
  const sortKey = parseSortKey(sp.sort);
  const sortDir = parseSortDir(sp.dir);

  const container = getContainer();
  const workspaceService = container.resolve<IWorkspaceService>(
    WORKSPACE_DI_TOKENS.WORKSPACE_SERVICE
  );

  const info = await workspaceService.getInfo(slug);

  if (!info) {
    notFound();
  }

  // Get preferences for starred worktrees
  const workspaces = await workspaceService.list();
  const ws = workspaces.find((w) => w.slug === slug);
  const starredWorktrees = new Set(ws?.toJSON().preferences.starredWorktrees ?? []);

  // Enrich worktrees with created/updated timestamps for sorting.
  const timestamps = await getWorktreeTimestamps(info.worktrees.map((w) => w.path));
  const enrichedWorktrees = info.worktrees.map((w) => ({
    ...w,
    createdAt: timestamps.get(w.path)?.createdAt ?? null,
    updatedAt: timestamps.get(w.path)?.updatedAt ?? null,
  }));

  // Sort: main worktree first, then starred, then by the selected field/direction
  // (default: most recently updated).
  const sortedWorktrees = sortWorktreesBy(
    enrichedWorktrees,
    starredWorktrees,
    sortKey,
    sortDir,
    info.path
  );

  // Build a sort-control href: toggle direction if the field is already active,
  // otherwise select it with its natural default direction.
  const sortHref = (key: WorktreeSortKey): string => {
    const dir = key === sortKey ? (sortDir === 'asc' ? 'desc' : 'asc') : defaultDirForKey(key);
    return `/workspaces/${slug}?sort=${key}&dir=${dir}`;
  };

  const sortOptions: { key: WorktreeSortKey; label: string }[] = [
    { key: 'updated', label: 'Updated' },
    { key: 'created', label: 'Created' },
    { key: 'name', label: 'Name' },
  ];

  const fmtWhen = (ms: number | null): string =>
    ms === null ? '—' : new Date(ms).toLocaleDateString();

  return (
    <div className="container mx-auto py-6">
      {/* Header */}
      <div className="mb-6 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <FolderOpen className="h-8 w-8" />
          <div>
            <h1 className="text-3xl font-bold">{info.name}</h1>
            <p className="text-muted-foreground">{info.slug}</p>
          </div>
        </div>
        <WorkspaceRemoveButton slug={info.slug} name={info.name} />
      </div>

      {/* Info Card */}
      <div className="mb-8 rounded-lg border p-6">
        <dl className="grid gap-4 md:grid-cols-2">
          <div>
            <dt className="text-sm font-medium text-muted-foreground">Path</dt>
            <dd className="mt-1">
              <code className="rounded bg-muted px-2 py-1 text-sm">{info.path}</code>
            </dd>
          </div>
          <div>
            <dt className="text-sm font-medium text-muted-foreground">Created</dt>
            <dd className="mt-1">{info.createdAt.toLocaleDateString()}</dd>
          </div>
          <div>
            <dt className="text-sm font-medium text-muted-foreground">Git Repository</dt>
            <dd className="mt-1">{info.hasGit ? 'Yes' : 'No'}</dd>
          </div>
          <div>
            <dt className="text-sm font-medium text-muted-foreground">Worktrees</dt>
            <dd className="mt-1">{info.worktrees.length}</dd>
          </div>
        </dl>
      </div>

      {/* Worktrees */}
      <div className="rounded-lg border">
        <div className="flex items-center justify-between gap-3 border-b bg-muted/50 px-4 py-3">
          <h2 className="flex items-center gap-2 font-semibold">
            <GitBranch className="h-5 w-5" />
            Worktrees
          </h2>
          {info.worktrees.length > 1 && (
            <div className="flex items-center gap-1 text-sm">
              <span className="mr-1 text-muted-foreground">Sort</span>
              {sortOptions.map(({ key, label }) => {
                const isActive = key === sortKey;
                const arrowDir = isActive ? sortDir : defaultDirForKey(key);
                return (
                  <Link
                    key={key}
                    href={sortHref(key)}
                    aria-label={`Sort by ${label} ${
                      isActive ? (sortDir === 'asc' ? 'descending' : 'ascending') : arrowDir
                    }`}
                    aria-pressed={isActive}
                    className={`flex items-center gap-1 rounded px-2 py-1 hover:bg-muted ${
                      isActive ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground'
                    }`}
                  >
                    {label}
                    {arrowDir === 'asc' ? (
                      <ArrowUp className={`h-3.5 w-3.5 ${isActive ? '' : 'opacity-40'}`} />
                    ) : (
                      <ArrowDown className={`h-3.5 w-3.5 ${isActive ? '' : 'opacity-40'}`} />
                    )}
                  </Link>
                );
              })}
            </div>
          )}
        </div>

        {info.worktrees.length === 0 ? (
          <div className="p-6 text-center text-muted-foreground">
            No worktrees found. This workspace is not a git repository or git worktree detection
            failed.
          </div>
        ) : (
          <div className="divide-y">
            {sortedWorktrees.map((worktree) => {
              const label = worktree.branch || (worktree.isDetached ? 'detached HEAD' : 'unknown');
              const landingUrl = `/workspaces/${slug}/browser?worktree=${encodeURIComponent(worktree.path)}&terminal=open`;
              const samplesUrl = `/workspaces/${slug}/samples?worktree=${encodeURIComponent(worktree.path)}`;
              const agentsUrl = `/workspaces/${slug}/agents?worktree=${encodeURIComponent(worktree.path)}`;
              const isStarred = starredWorktrees.has(worktree.path);

              return (
                <div
                  key={worktree.path}
                  className="flex items-center justify-between px-4 py-3 hover:bg-muted/50"
                >
                  <div className="flex items-center gap-3">
                    <form action={toggleWorktreeStar}>
                      <input type="hidden" name="slug" value={slug} />
                      <input type="hidden" name="worktreePath" value={worktree.path} />
                      <input type="hidden" name="action" value={isStarred ? 'unstar' : 'star'} />
                      <button
                        type="submit"
                        className="rounded p-1 text-muted-foreground hover:text-yellow-500"
                        aria-label={isStarred ? `Unstar ${label}` : `Star ${label}`}
                      >
                        <Star
                          className={`h-4 w-4 ${isStarred ? 'fill-yellow-500 text-yellow-500' : ''}`}
                        />
                      </button>
                    </form>
                    <Link
                      href={landingUrl}
                      prefetch={false}
                      className="flex items-center gap-3 hover:underline"
                    >
                      <GitBranch className="h-4 w-4 text-muted-foreground" />
                      <div>
                        <div className="font-medium">{label}</div>
                        <code className="text-xs text-muted-foreground">{worktree.path}</code>
                      </div>
                    </Link>
                  </div>
                  <div className="flex items-center gap-4">
                    <span
                      className="hidden text-xs text-muted-foreground sm:inline"
                      title={`Created ${fmtWhen(worktree.createdAt)} · Updated ${fmtWhen(worktree.updatedAt)}`}
                    >
                      {sortKey === 'created' ? 'Created' : 'Updated'}{' '}
                      {fmtWhen(sortKey === 'created' ? worktree.createdAt : worktree.updatedAt)}
                    </span>
                    <Link
                      href={landingUrl}
                      prefetch={false}
                      className="flex items-center gap-1 text-sm text-primary hover:underline"
                      title="Worktree Overview"
                    >
                      <LayoutDashboard className="h-4 w-4" />
                      Overview
                    </Link>
                    <Link
                      href={agentsUrl}
                      prefetch={false}
                      className="flex items-center gap-1 text-sm text-muted-foreground hover:text-primary hover:underline"
                      title="Agent Sessions"
                    >
                      <Bot className="h-4 w-4" />
                      Agents
                    </Link>
                    <Link
                      href={samplesUrl}
                      prefetch={false}
                      className="flex items-center gap-1 text-sm text-muted-foreground hover:text-primary hover:underline"
                      title="Code Samples"
                    >
                      <FileText className="h-4 w-4" />
                      Samples
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
