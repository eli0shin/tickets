import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runGit, type GitResult } from './git.ts';
import { createTracker } from './tracker/index.ts';

/** A sync step that failed; the command still runs and the next invocation retries. */
export type WorkspaceSyncWarning = {
  readonly workspaceRoot: string;
  readonly step: 'inspect' | 'commit' | 'pull' | 'push';
  readonly detail: string;
};

export type WorkspaceSync = {
  /**
   * Commit uncommitted Workspace changes, then rebase onto the upstream. Only the
   * first call per invocation does anything; a Workspace outside a Git work tree,
   * or on a branch without an upstream, is left alone.
   */
  begin(workspaceRoot: string): Promise<WorkspaceSyncWarning | undefined>;
  /** Commit the command's Workspace changes and push anything unpushed. */
  finish(commitMessage: string): Promise<WorkspaceSyncWarning | undefined>;
};

type Session = {
  readonly workspaceRoot: string;
  readonly remote: string;
  readonly remoteRef: string;
  /** False once a step failed: later steps would fail the same way, so skip them. */
  canCommit: boolean;
  canPush: boolean;
};

const networkTimeoutMs = 30_000;
/** Git tracks no directories, so an empty status gets this hidden file, which the tracker ignores. */
const statusKeeper = '.gitkeep';
const beginCommitMessage = 'tickets: commit Workspace edits';
const inProgressOperations = [
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
] as const;

export function createWorkspaceSync(): WorkspaceSync {
  let started = false;
  let session: Session | undefined;

  return {
    async begin(workspaceRoot) {
      if (started) return undefined;
      started = true;
      const inspection = await inspectWorkspaceRepository(workspaceRoot);
      if (inspection === undefined) return undefined;
      if ('detail' in inspection) return inspection;
      session = inspection;
      return (
        (await commitWorkspace(session, beginCommitMessage)) ??
        (await pullWorkspace(session))
      );
    },
    async finish(commitMessage) {
      if (session === undefined) return undefined;
      const current = session;
      session = undefined;
      return (
        (await commitWorkspace(current, commitMessage)) ??
        (await pushWorkspace(current))
      );
    },
  };
}

async function inspectWorkspaceRepository(
  workspaceRoot: string
): Promise<Session | WorkspaceSyncWarning | undefined> {
  const worktree = await runGit(workspaceRoot, [
    'rev-parse',
    '--is-inside-work-tree',
  ]);
  if (!worktree.ok || worktree.stdout !== 'true') return undefined;

  const branch = await runGit(workspaceRoot, ['symbolic-ref', '-q', 'HEAD']);
  const branchRef = branch.ok
    ? branch.stdout
    : await branchBeingRebased(workspaceRoot);
  if (branchRef === undefined) return undefined;
  const upstream = await runGit(workspaceRoot, [
    'for-each-ref',
    '--format=%(upstream:remotename)%00%(upstream:remoteref)',
    branchRef,
  ]);
  if (!upstream.ok) return undefined;
  const [remote = '', remoteRef = ''] = upstream.stdout.split('\0');
  if (remote === '' || remoteRef === '') return undefined;

  const warning = await inProgressWarning(workspaceRoot);
  if (warning !== undefined) return warning;
  return {
    workspaceRoot,
    remote,
    remoteRef,
    canCommit: true,
    canPush: true,
  };
}

/** A stopped rebase detaches HEAD; its state still names the branch. */
async function branchBeingRebased(
  workspaceRoot: string
): Promise<string | undefined> {
  const paths = await runGit(workspaceRoot, [
    'rev-parse',
    '--git-path',
    'rebase-merge/head-name',
    '--git-path',
    'rebase-apply/head-name',
  ]);
  if (!paths.ok) return undefined;
  for (const path of paths.stdout.split('\n')) {
    try {
      const branch = (
        await readFile(resolve(workspaceRoot, path), 'utf8')
      ).trim();
      if (branch.startsWith('refs/heads/')) return branch;
    } catch {
      // This kind of rebase isn't in progress.
    }
  }
  return undefined;
}

async function inProgressWarning(
  workspaceRoot: string
): Promise<WorkspaceSyncWarning | undefined> {
  const operation = await operationInProgress(workspaceRoot);
  return operation === undefined
    ? undefined
    : {
        workspaceRoot,
        step: 'inspect',
        detail: `a ${operation} is in progress in its repository`,
      };
}

async function operationInProgress(
  workspaceRoot: string
): Promise<string | undefined> {
  const paths = await runGit(workspaceRoot, [
    'rev-parse',
    ...inProgressOperations.flatMap(([path]) => ['--git-path', path]),
  ]);
  if (!paths.ok) return undefined;
  const resolved = paths.stdout.split('\n');
  for (const [index, [, operation]] of inProgressOperations.entries()) {
    if (await exists(resolve(workspaceRoot, resolved[index] ?? ''))) {
      return operation;
    }
  }
  return undefined;
}

/** Stage and commit only paths inside the Workspace directory. */
async function commitWorkspace(
  session: Session,
  message: string
): Promise<WorkspaceSyncWarning | undefined> {
  if (!session.canCommit) return undefined;
  const { workspaceRoot } = session;
  const kept = await keepEmptyStatuses(workspaceRoot);
  if (kept !== undefined) {
    session.canCommit = false;
    session.canPush = false;
    return { workspaceRoot, step: 'commit', detail: kept };
  }
  const status = await runGit(workspaceRoot, [
    'status',
    '--porcelain',
    '--',
    '.',
  ]);
  if (status.ok && status.stdout === '') return undefined;

  const result = await firstFailure([
    () => runGit(workspaceRoot, ['add', '--all', '--', '.']),
    () =>
      runGit(workspaceRoot, ['commit', '--quiet', '-m', message, '--', '.']),
  ]);
  if (result === undefined) return undefined;
  session.canCommit = false;
  session.canPush = false;
  return { workspaceRoot, step: 'commit', detail: result };
}

/** Give every empty status directory a placeholder so Git carries it to other clones. */
async function keepEmptyStatuses(
  workspaceRoot: string
): Promise<string | undefined> {
  const tracker = createTracker(workspaceRoot);
  try {
    for (const project of (await tracker.discoverProjects()).entries) {
      const statuses = await tracker.discoverStatuses(project.name);
      for (const status of statuses.entries) {
        if ((await readdir(status.path)).length === 0) {
          await writeFile(join(status.path, statusKeeper), '');
        }
      }
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function pullWorkspace(
  session: Session
): Promise<WorkspaceSyncWarning | undefined> {
  const { workspaceRoot } = session;
  const fetched = await runGit(workspaceRoot, ['fetch', '--quiet'], {
    timeoutMs: networkTimeoutMs,
  });
  if (!fetched.ok) {
    session.canPush = false;
    return { workspaceRoot, step: 'pull', detail: gitDetail(fetched.stderr) };
  }

  const behind = await runGit(workspaceRoot, [
    'rev-list',
    '--count',
    'HEAD..@{upstream}',
  ]);
  if (behind.ok && behind.stdout === '0') return undefined;

  const rebased = await runGit(workspaceRoot, [
    '-c',
    'rebase.autoStash=false',
    'rebase',
    '--quiet',
    '@{upstream}',
  ]);
  if (rebased.ok) return undefined;

  session.canPush = false;
  const detail = gitDetail(rebased.stderr);
  if ((await operationInProgress(workspaceRoot)) !== 'rebase') {
    return { workspaceRoot, step: 'pull', detail };
  }
  const aborted = await runGit(workspaceRoot, ['rebase', '--abort']);
  if (aborted.ok) {
    return {
      workspaceRoot,
      step: 'pull',
      detail: `${detail}; aborted the rebase and kept local commits`,
    };
  }
  session.canCommit = false;
  return {
    workspaceRoot,
    step: 'pull',
    detail: `${detail}; could not abort the rebase (${gitDetail(aborted.stderr)})`,
  };
}

async function pushWorkspace(
  session: Session
): Promise<WorkspaceSyncWarning | undefined> {
  if (!session.canPush) return undefined;
  const { workspaceRoot, remote, remoteRef } = session;
  const ahead = await runGit(workspaceRoot, [
    'rev-list',
    '--count',
    '@{upstream}..HEAD',
  ]);
  if (ahead.ok && ahead.stdout === '0') return undefined;

  const pushed = await runGit(
    workspaceRoot,
    ['push', '--quiet', remote, `HEAD:${remoteRef}`],
    { timeoutMs: networkTimeoutMs }
  );
  return pushed.ok
    ? undefined
    : { workspaceRoot, step: 'push', detail: gitDetail(pushed.stderr) };
}

async function firstFailure(
  steps: readonly (() => Promise<GitResult>)[]
): Promise<string | undefined> {
  for (const step of steps) {
    const result = await step();
    if (!result.ok) return gitDetail(result.stderr);
  }
  return undefined;
}

/** Reduce Git's stderr to its first meaningful line. */
function gitDetail(stderr: string): string {
  const line = stderr
    .split('\n')
    .map((value) => value.trim())
    .find((value) => value !== '' && !value.startsWith('hint:'));
  return line ?? 'git failed without a message';
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
