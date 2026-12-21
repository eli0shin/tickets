import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

type ProcessResult = { stdout: string; stderr: string; exitCode: number };

type SyncedWorkspace = {
  /** Bare repository standing in for the network remote. */
  readonly remote: string;
  /** Clone the CLI operates on. */
  readonly clone: string;
  /** Workspace directory inside `clone`. */
  readonly workspace: string;
  /** Another machine's clone of the same remote. */
  readonly peer: string;
  /** The Workspace directory inside `peer`. */
  readonly peerWorkspace: string;
};

const cli = resolve(import.meta.dir, '../src/cli.ts');
const repositoryOverrideVariables = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_WORK_TREE',
]);
const projectSource = '---\nDefault-Status: todo\n---\n';
const ticketSource =
  '---\nAssigned-To:\nTags: []\nParent:\nBlocked-By: []\n---\nOriginal body\n';

let root: string;
let home: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'tickets-sync-')));
  home = join(root, 'home');
  await mkdir(home);
  await writeFile(join(root, 'gitconfig'), '');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function environment(): Record<string, string> {
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined &&
      !repositoryOverrideVariables.has(entry[0].toUpperCase())
  );
  return {
    ...Object.fromEntries(inherited),
    HOME: home,
    XDG_CONFIG_HOME: join(root, 'config-home'),
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Sync Test',
    GIT_AUTHOR_EMAIL: 'sync@example.invalid',
    GIT_COMMITTER_NAME: 'Sync Test',
    GIT_COMMITTER_EMAIL: 'sync@example.invalid',
  };
}

async function exec(command: string[], cwd: string): Promise<ProcessResult> {
  const child = Bun.spawn(command, {
    cwd,
    env: environment(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function git(cwd: string, arguments_: string[]): Promise<string> {
  const result = await exec(['git', '-C', cwd, ...arguments_], root);
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout.trimEnd();
}

async function tickets(
  arguments_: string[],
  cwd: string = root
): Promise<ProcessResult> {
  return await exec(['bun', cli, ...arguments_], cwd);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** A Workspace in `clone/workspaceDirectory` tracking a bare remote, plus a peer clone. */
async function createSyncedWorkspace(
  clone = join(root, 'clone'),
  workspaceDirectory = 'workspace'
): Promise<SyncedWorkspace> {
  const remote = join(root, 'remote.git');
  const peer = join(root, 'peer');
  await git(root, [
    'init',
    '--quiet',
    '--bare',
    '--initial-branch=main',
    remote,
  ]);
  await git(root, ['clone', '--quiet', remote, peer]);
  const peerWorkspace = join(peer, workspaceDirectory);
  await mkdir(join(peerWorkspace, 'alpha', 'todo'), { recursive: true });
  await writeFile(join(peerWorkspace, 'alpha', 'project.md'), projectSource);
  await writeFile(
    join(peerWorkspace, 'alpha', 'todo', '001-first.md'),
    ticketSource
  );
  await writeFile(join(peer, 'README.md'), 'Workspace repository\n');
  await git(peer, ['add', '--all']);
  await git(peer, ['commit', '--quiet', '-m', 'Seed the Workspace']);
  await git(peer, ['push', '--quiet', 'origin', 'HEAD:main']);
  await git(peer, ['branch', '--quiet', '--set-upstream-to=origin/main']);
  await git(root, ['clone', '--quiet', remote, clone]);
  return {
    remote,
    clone,
    workspace: join(clone, workspaceDirectory),
    peer,
    peerWorkspace,
  };
}

async function pushFromPeer(
  { peer, peerWorkspace }: SyncedWorkspace,
  path: string,
  content: string
): Promise<void> {
  await mkdir(resolve(peerWorkspace, path, '..'), { recursive: true });
  await writeFile(join(peerWorkspace, path), content);
  await git(peer, ['add', '--all']);
  await git(peer, ['commit', '--quiet', '-m', `Peer edits ${path}`]);
  await git(peer, ['push', '--quiet']);
}

async function head(repository: string, revision = 'HEAD'): Promise<string> {
  return await git(repository, ['rev-parse', revision]);
}

async function subjects(repository: string, count: number): Promise<string[]> {
  const log = await git(repository, [
    'log',
    `-${String(count)}`,
    '--format=%s',
  ]);
  return log.split('\n');
}

/** Creating a status leaves it an empty directory when the Workspace doesn't sync. */
async function expectEmptyStatusLeftAlone(workspace: string): Promise<void> {
  expect(
    await tickets([
      '--workspace',
      workspace,
      '--project',
      'alpha',
      'status',
      'create',
      'review',
    ])
  ).toEqual({
    stdout: `${join(workspace, 'alpha', 'review')}\n`,
    stderr: '',
    exitCode: 0,
  });
  expect(await readdir(join(workspace, 'alpha', 'review'))).toEqual([]);
}

describe('Workspace without Git sync', () => {
  test('a Workspace outside any Git repository behaves as before', async () => {
    const workspace = join(root, 'plain-workspace');
    await mkdir(join(workspace, 'alpha', 'todo'), { recursive: true });
    await writeFile(join(workspace, 'alpha', 'project.md'), projectSource);

    expect(
      await tickets([
        '--workspace',
        workspace,
        '--project',
        'alpha',
        'create',
        'Plain work',
      ])
    ).toEqual({
      stdout: `${join(workspace, 'alpha', 'todo', '001-plain-work.md')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(
      await exec(['git', 'rev-parse', '--is-inside-work-tree'], workspace)
    ).toEqual({
      stdout: '',
      stderr:
        'fatal: not a git repository (or any of the parent directories): .git\n',
      exitCode: 128,
    });
    await expectEmptyStatusLeftAlone(workspace);
  });

  test('a Workspace on a branch without an upstream is neither committed nor pushed', async () => {
    const workspace = join(root, 'local-only');
    await mkdir(join(workspace, 'alpha', 'todo'), { recursive: true });
    await writeFile(join(workspace, 'alpha', 'project.md'), projectSource);
    await git(root, ['init', '--quiet', '--initial-branch=main', workspace]);
    await git(workspace, ['add', '--all']);
    await git(workspace, ['commit', '--quiet', '-m', 'Seed']);

    expect(
      await tickets([
        '--workspace',
        workspace,
        '--project',
        'alpha',
        'create',
        'Local work',
      ])
    ).toEqual({
      stdout: `${join(workspace, 'alpha', 'todo', '001-local-work.md')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await subjects(workspace, 5)).toEqual(['Seed']);
    expect(
      await git(workspace, ['status', '--porcelain', '--untracked-files=all'])
    ).toBe('?? alpha/todo/001-local-work.md');
    await expectEmptyStatusLeftAlone(workspace);
  });
});

describe('Git-backed Workspace sync', () => {
  test('pulls a remote change before reading', async () => {
    const synced = await createSyncedWorkspace();
    await pushFromPeer(synced, 'alpha/todo/002-from-peer.md', ticketSource);
    const todo = join(synced.workspace, 'alpha', 'todo');

    expect(
      await tickets([
        '--workspace',
        synced.workspace,
        '--project',
        'alpha',
        'list',
      ])
    ).toEqual({
      stdout: `todo\t001-first\t${join(todo, '001-first.md')}\ntodo\t002-from-peer\t${join(todo, '002-from-peer.md')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await head(synced.clone)).toBe(await head(synced.remote));
  });

  test('commits and pushes a mutation', async () => {
    const synced = await createSyncedWorkspace();

    expect(
      await tickets([
        '--workspace',
        synced.workspace,
        '--project',
        'alpha',
        'move',
        '001-first',
        'done',
      ])
    ).toEqual({
      stdout: `${join(synced.workspace, 'alpha', 'done', '001-first.md')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await subjects(synced.remote, 2)).toEqual([
      'tickets move 001-first done',
      'Seed the Workspace',
    ]);
    expect(await head(synced.clone)).toBe(await head(synced.remote));
    expect(await git(synced.clone, ['status', '--porcelain'])).toBe('');
  });

  test('a peer creates a ticket in a project another clone created', async () => {
    const synced = await createSyncedWorkspace();
    expect(
      await tickets([
        '--workspace',
        synced.workspace,
        'project',
        'create',
        'beta',
      ])
    ).toEqual({
      stdout: `${join(synced.workspace, 'beta')}\n`,
      stderr: '',
      exitCode: 0,
    });

    expect(
      await tickets([
        '--workspace',
        synced.peerWorkspace,
        '--project',
        'beta',
        'create',
        'Peer work',
      ])
    ).toEqual({
      stdout: `${join(synced.peerWorkspace, 'beta', 'todo', '001-peer-work.md')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await head(synced.peer)).toBe(await head(synced.remote));
  });

  test('a peer creates a ticket after another clone emptied its status', async () => {
    const synced = await createSyncedWorkspace();
    const base = ['--workspace', synced.workspace, '--project', 'alpha'];
    expect((await tickets([...base, 'move', '001-first', 'done'])).stderr).toBe(
      ''
    );

    expect(
      await tickets([
        '--workspace',
        synced.peerWorkspace,
        '--project',
        'alpha',
        'create',
        'Peer work',
      ])
    ).toEqual({
      stdout: `${join(synced.peerWorkspace, 'alpha', 'todo', '002-peer-work.md')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await tickets([...base, 'list'])).toEqual({
      stdout: `todo\t002-peer-work\t${join(synced.workspace, 'alpha', 'todo', '002-peer-work.md')}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('a created status reaches a peer', async () => {
    const synced = await createSyncedWorkspace();
    expect(
      await tickets([
        '--workspace',
        synced.workspace,
        '--project',
        'alpha',
        'status',
        'create',
        'review',
      ])
    ).toEqual({
      stdout: `${join(synced.workspace, 'alpha', 'review')}\n`,
      stderr: '',
      exitCode: 0,
    });

    const peerAlpha = join(synced.peerWorkspace, 'alpha');
    expect(
      await tickets([
        '--workspace',
        synced.peerWorkspace,
        '--project',
        'alpha',
        'status',
        'list',
      ])
    ).toEqual({
      stdout: `review\t${join(peerAlpha, 'review')}\ntodo\t${join(peerAlpha, 'todo')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(
      await tickets([
        '--workspace',
        synced.peerWorkspace,
        '--project',
        'alpha',
        'lint',
      ])
    ).toEqual({ stdout: '', stderr: '', exitCode: 0 });
  });

  test('commits hand edits on the next invocation, staging only the Workspace', async () => {
    const synced = await createSyncedWorkspace();
    const ticketPath = join(synced.workspace, 'alpha', 'todo', '001-first.md');
    await appendFile(ticketPath, 'Edited by hand\n');
    await appendFile(join(synced.clone, 'README.md'), 'Staged elsewhere\n');
    await git(synced.clone, ['add', 'README.md']);
    await writeFile(join(synced.clone, 'outside.txt'), 'Not the Workspace\n');

    expect(
      await tickets([
        '--workspace',
        synced.workspace,
        '--project',
        'alpha',
        'list',
      ])
    ).toEqual({
      stdout: `todo\t001-first\t${ticketPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await subjects(synced.remote, 1)).toEqual([
      'tickets: commit Workspace edits',
    ]);
    expect(
      await git(synced.remote, ['show', '--format=', '--name-only', 'HEAD'])
    ).toBe('workspace/alpha/todo/001-first.md');
    expect(
      await git(synced.remote, [
        'show',
        'HEAD:workspace/alpha/todo/001-first.md',
      ])
    ).toBe(`${ticketSource}Edited by hand`);
    expect(await git(synced.clone, ['status', '--porcelain'])).toBe(
      'M  README.md\n?? outside.txt'
    );
  });

  test('a read-only invocation pushes unpushed commits', async () => {
    const synced = await createSyncedWorkspace();
    const ticketPath = join(synced.workspace, 'alpha', 'todo', '001-first.md');
    await appendFile(ticketPath, 'Committed locally\n');
    await git(synced.clone, ['commit', '--quiet', '-am', 'Local commit']);

    expect(
      await tickets([
        '--workspace',
        synced.workspace,
        '--project',
        'alpha',
        'show',
        '001-first',
      ])
    ).toEqual({
      stdout: `${ticketPath}\n${ticketSource}Committed locally\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await subjects(synced.remote, 1)).toEqual(['Local commit']);
    expect(await head(synced.clone)).toBe(await head(synced.remote));
  });

  test('an Embedded-Project-only invocation does not sync the default Workspace', async () => {
    const synced = await createSyncedWorkspace(
      join(home, '.local', 'state', 'tickets'),
      '.'
    );
    await pushFromPeer(synced, 'alpha/todo/002-from-peer.md', ticketSource);
    const ticketPath = join(synced.workspace, 'alpha', 'todo', '001-first.md');
    await appendFile(ticketPath, 'Edited by hand\n');
    const cloneHead = await head(synced.clone);
    const remoteHead = await head(synced.remote);
    const research = join(root, 'research');
    const embedded = join(research, '.tickets');
    await mkdir(research);

    expect(await tickets(['init'], research)).toEqual({
      stdout: `${embedded}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await tickets(['create', 'Embedded work'], research)).toEqual({
      stdout: `${join(embedded, 'todo', '001-embedded-work.md')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await tickets(['list'], research)).toEqual({
      stdout: `todo\t001-embedded-work\t${join(embedded, 'todo', '001-embedded-work.md')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await head(synced.clone)).toBe(cloneHead);
    expect(await head(synced.remote)).toBe(remoteHead);
    expect(await git(synced.clone, ['status', '--porcelain'])).toBe(
      ' M alpha/todo/001-first.md'
    );

    // A qualified reference reads the default Workspace, so it syncs.
    expect(await tickets(['show', 'alpha/002-from-peer'], research)).toEqual({
      stdout: `${join(synced.workspace, 'alpha', 'todo', '002-from-peer.md')}\n${ticketSource}`,
      stderr: '',
      exitCode: 0,
    });
    expect(await subjects(synced.remote, 2)).toEqual([
      'tickets: commit Workspace edits',
      'Peer edits alpha/todo/002-from-peer.md',
    ]);
    expect(await head(synced.clone)).toBe(await head(synced.remote));
  });

  test('an unreachable remote warns, keeps the local commit, and pushes once reachable', async () => {
    const synced = await createSyncedWorkspace();
    const missing = join(root, 'missing.git');
    await git(synced.clone, ['remote', 'set-url', 'origin', missing]);
    const base = ['--workspace', synced.workspace, '--project', 'alpha'];

    const offline = await tickets([...base, 'create', 'Offline work']);
    expect(offline).toEqual({
      stdout: `${join(synced.workspace, 'alpha', 'todo', '002-offline-work.md')}\n`,
      stderr: `Warning: Could not pull the Workspace at ${synced.workspace}: fatal: '${missing}' does not appear to be a git repository\n`,
      exitCode: 0,
    });
    expect(await subjects(synced.clone, 1)).toEqual([
      'tickets create Offline work',
    ]);
    expect(await git(synced.clone, ['status', '--porcelain'])).toBe('');

    await git(synced.clone, ['remote', 'set-url', 'origin', synced.remote]);
    expect((await tickets([...base, 'list'])).stderr).toBe('');
    expect(await subjects(synced.remote, 1)).toEqual([
      'tickets create Offline work',
    ]);
    expect(await head(synced.clone)).toBe(await head(synced.remote));
  });

  test('a conflicting remote change warns, aborts the rebase, and keeps local commits', async () => {
    const synced = await createSyncedWorkspace();
    const ticketPath = join(synced.workspace, 'alpha', 'todo', '001-first.md');
    await pushFromPeer(
      synced,
      'alpha/todo/001-first.md',
      `${ticketSource}Peer line\n`
    );
    await appendFile(ticketPath, 'Local line\n');
    const remoteHead = await head(synced.remote);

    const result = await tickets([
      '--workspace',
      synced.workspace,
      '--project',
      'alpha',
      'list',
    ]);
    expect({
      ...result,
      stderr: result.stderr.replace(
        /apply [0-9a-f]+\.\.\./u,
        'apply <commit>...'
      ),
    }).toEqual({
      stdout: `todo\t001-first\t${ticketPath}\n`,
      stderr: `Warning: Could not pull the Workspace at ${synced.workspace}: error: could not apply <commit>... tickets: commit Workspace edits; aborted the rebase and kept local commits\n`,
      exitCode: 0,
    });
    expect(
      await exists(
        join(
          synced.clone,
          await git(synced.clone, ['rev-parse', '--git-path', 'rebase-merge'])
        )
      )
    ).toBe(false);
    expect(await git(synced.clone, ['status', '--porcelain'])).toBe('');
    expect(await subjects(synced.clone, 1)).toEqual([
      'tickets: commit Workspace edits',
    ]);
    expect(await readFile(ticketPath, 'utf8')).toBe(
      `${ticketSource}Local line\n`
    );
    expect(await head(synced.remote)).toBe(remoteHead);
  });

  test('a Git operation already in progress is reported and left alone', async () => {
    const synced = await createSyncedWorkspace();
    const ticketPath = join(synced.workspace, 'alpha', 'todo', '001-first.md');
    await pushFromPeer(
      synced,
      'alpha/todo/001-first.md',
      `${ticketSource}Peer line\n`
    );
    await appendFile(ticketPath, 'Local line\n');
    await git(synced.clone, ['commit', '--quiet', '-am', 'Local commit']);
    await git(synced.clone, ['fetch', '--quiet']);
    expect(
      (await exec(['git', 'rebase', '@{upstream}'], synced.clone)).exitCode
    ).toBe(1);
    const status = await git(synced.clone, ['status', '--porcelain']);

    expect(
      await tickets([
        '--workspace',
        synced.workspace,
        '--project',
        'alpha',
        'list',
      ])
    ).toEqual({
      stdout: `todo\t001-first\t${ticketPath}\n`,
      stderr: `Warning: Did not sync the Workspace at ${synced.workspace}: a rebase is in progress in its repository\n`,
      exitCode: 0,
    });
    expect(await git(synced.clone, ['status', '--porcelain'])).toBe(status);
    expect(
      await exists(
        join(
          synced.clone,
          await git(synced.clone, ['rev-parse', '--git-path', 'rebase-merge'])
        )
      )
    ).toBe(true);
  });
});
