// Per-task workspaces (plan §11.3). Isolated working copies: git worktree by
// default for VCS projects, CoW/reflink copy for non-VCS. The workspace is the
// bind-mounted root a container may write to; everything else in the container
// filesystem is ephemeral and discarded with --rm.
import { spawnSync } from 'node:child_process';
import { mkdirSync, existsSync, cpSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

export class WorkspaceError extends Error {}

function isGitRepo(dir) {
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
  return r.status === 0 && (r.stdout || '').trim() === 'true';
}

// Prepare a workspace directory under `root/workspaces/<taskId>`.
// mode: 'auto' (worktree if VCS else copy), 'worktree', 'copy', 'empty'.
export function prepareWorkspace(root, taskId, { sourceDir = null, mode = 'auto' } = {}) {
  const wsRoot = resolve(join(root, 'workspaces'));
  mkdirSync(wsRoot, { recursive: true });
  const dest = resolve(join(wsRoot, taskId));
  if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });

  const useWorktree = mode === 'worktree' || (mode === 'auto' && sourceDir && isGitRepo(sourceDir));
  if (useWorktree) {
    const r = spawnSync('git', ['-C', sourceDir, 'worktree', 'add', '--detach', dest, 'HEAD'], { encoding: 'utf8' });
    if (r.status !== 0) throw new WorkspaceError(`git worktree add failed: ${(r.stderr || '').slice(0, 200)}`);
    return { path: dest, kind: 'worktree' };
  }

  if (sourceDir && existsSync(sourceDir)) {
    // CoW/reflink copy for non-VCS sources; falls back to plain copy.
    const cp = spawnSync('cp', ['-a', '--reflink=auto', `${resolve(sourceDir)}/.`, dest], { encoding: 'utf8' });
    if (cp.status !== 0) {
      cpSync(sourceDir, dest, { recursive: true });  // node fallback
    }
    return { path: dest, kind: 'copy' };
  }

  return { path: dest, kind: 'empty' };
}

// Remove a workspace (and prune a worktree if one was created).
export function removeWorkspace(root, taskId, { sourceDir = null } = {}) {
  const dest = resolve(join(root, 'workspaces', taskId));
  if (!existsSync(dest)) return;
  if (sourceDir && isGitRepo(sourceDir)) {
    spawnSync('git', ['-C', sourceDir, 'worktree', 'remove', '--force', dest], { encoding: 'utf8' });
  }
  rmSync(dest, { recursive: true, force: true });
}