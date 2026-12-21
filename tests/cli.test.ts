import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { version } from '../package.json';
import { createProgram } from '../src/cli.ts';
import type { UpdateDependencies } from '../src/commands/update.ts';
import { isNewerVersion } from '../src/update.ts';
import { createLintWorkspace } from './fixtures/lint-workspace.ts';

const repositoryRoot = join(import.meta.dir, '..');
const assetPath = join(repositoryRoot, 'assets/tickets/SKILL.md');
let temporaryDirectory: string;
let executablePath: string;
let interactiveExecutablePath: string;
let updateExecutableProbePath: string;

const helpOutput = `Usage: tickets [options] [command]

Manage tickets in a local filesystem tracker

Options:
  -V, --version                    output the version number
  --workspace <path>               override the default ~/.local/state/tickets
                                   workspace
  --project <name>                 select a project by name
  -h, --help                       display help for command

Commands:
  init [options]                   initialize an Embedded Project in the current
                                   directory
  project                          manage projects
  status                           manage statuses
  show <selector>                  show a ticket path and complete document
  list [options] [status]          list tickets in one status (defaults to
                                   Default-Status)
  search [options]                 search tickets using structured criteria
  create [options] <description>   create a ticket in the selected project
  rename <selector> <description>  rename a ticket and update workspace
                                   references
  move <selector> <status>         move a ticket to another status
  done <selector>                  complete a ticket
  ui [options]                     open the local ticket board in your browser
  update                           update Tickets CLI to latest version
  skill                            manage agent skills
  lint [options]                   validate the selected project
  help [command]                   display help for command
`;

const searchHelpOutput = `Usage: tickets search [options]

search tickets using structured criteria

Options:
  --status <status>        match tickets in this status (repeatable) (default:
                           [])
  --tag <tag>              match every tag (default: [])
  --assigned-to <name>     exactly match every assignee name (default: [])
  --unassigned             match unassigned tickets
  --parent <selector>      match every parent selector (default: [])
  --blocked-by <selector>  match non-completed tickets with every blocker
                           selector (default: [])
  --unblocked              match non-completed tickets without blockers
  --json                   emit JSON output
  -h, --help               display help for command
`;

type ProcessResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

type RunOptions = {
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
};

type JsonRestrictionCase = {
  name: string;
  arguments: (workspace: string, skillTarget: string) => string[];
};

const unauthorizedJsonCommands: readonly JsonRestrictionCase[] = [
  {
    name: 'project create',
    arguments: (workspace: string) => [
      '--workspace',
      workspace,
      'project',
      'create',
      'new-project',
      '--json',
    ],
  },
  {
    name: 'status create',
    arguments: (workspace: string) => [
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
      'status',
      'create',
      'review',
      '--json',
    ],
  },
  {
    name: 'show',
    arguments: (workspace: string) => [
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
      'show',
      '001-original',
      '--json',
    ],
  },
  {
    name: 'create',
    arguments: (workspace: string) => [
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
      'create',
      'new-ticket',
      '--json',
    ],
  },
  {
    name: 'rename',
    arguments: (workspace: string) => [
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
      'rename',
      '001-original',
      'renamed',
      '--json',
    ],
  },
  {
    name: 'move',
    arguments: (workspace: string) => [
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
      'move',
      '001-original',
      'done',
      '--json',
    ],
  },
  {
    name: 'done',
    arguments: (workspace: string) => [
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
      'done',
      '001-original',
      '--json',
    ],
  },
  {
    name: 'skill install',
    arguments: (workspace: string, skillTarget: string) => [
      '--workspace',
      workspace,
      'skill',
      'install',
      '--target',
      skillTarget,
      '--json',
    ],
  },
];

const ticketSource =
  '---\nAssigned-To:\nTags: []\nParent:\nBlocked-By: []\n---\nOriginal ticket\n';

async function run(
  command: string[],
  { cwd = repositoryRoot, env, stdin }: RunOptions = {}
): Promise<ProcessResult> {
  const process = Bun.spawn(command, {
    cwd,
    env: {
      ...processEnv(),
      XDG_CONFIG_HOME: join(temporaryDirectory, 'config-home'),
      ...env,
    },
    stdin: stdin === undefined ? undefined : new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);

  return { stdout, stderr, exitCode };
}

async function captureProcessOutput(action: () => Promise<void>): Promise<{
  stdout: string;
  stderr: string;
  exitCode: typeof process.exitCode;
}> {
  let stdout = '';
  let stderr = '';
  const stdoutWrite = spyOn(process.stdout, 'write').mockImplementation(
    (chunk) => {
      stdout += String(chunk);
      return true;
    }
  );
  const stderrWrite = spyOn(process.stderr, 'write').mockImplementation(
    (chunk) => {
      stderr += String(chunk);
      return true;
    }
  );
  const previousExitCode = process.exitCode;

  try {
    await action();
    return {
      stdout,
      stderr,
      exitCode: process.exitCode === 0 ? undefined : process.exitCode,
    };
  } finally {
    stdoutWrite.mockRestore();
    stderrWrite.mockRestore();
    process.exitCode = previousExitCode ?? 0;
  }
}

function processEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined
    )
  );
}

/** Keep the default Workspace away from the real one, which may sync through Git. */
function isolatedHome(): string {
  return join(temporaryDirectory, 'isolated-home');
}

async function git(cwd: string, arguments_: string[]): Promise<void> {
  const result = await run(['git', '-C', cwd, ...arguments_]);
  if (result.exitCode !== 0) throw new Error(result.stderr);
}

async function sourceFilesMatching(pattern: RegExp): Promise<string[]> {
  const matches: string[] = [];
  for await (const sourceFile of new Bun.Glob('src/**/*.ts').scan({
    cwd: repositoryRoot,
  })) {
    const source = await readFile(join(repositoryRoot, sourceFile), 'utf8');
    if (pattern.test(source)) matches.push(sourceFile);
  }
  return matches;
}

beforeAll(async () => {
  // The CLI reports paths derived from its physical working directory and
  // executable path, so expected paths must not go through a symlinked tmpdir
  // such as macOS's /var -> /private/var.
  temporaryDirectory = await realpath(
    await mkdtemp(join(tmpdir(), 'tickets-packaging-'))
  );
  executablePath = join(temporaryDirectory, 'tickets');
  interactiveExecutablePath = join(temporaryDirectory, 'tickets-interactive');
  updateExecutableProbePath = join(temporaryDirectory, 'update-executable');
  const configDirectory = join(temporaryDirectory, 'config-home/tickets');
  await mkdir(configDirectory, { recursive: true });
  await writeFile(
    join(configDirectory, 'config.json'),
    JSON.stringify({ config: { updateBehavior: 'off' } })
  );

  for (const [source, output] of [
    ['src/cli.ts', executablePath],
    ['tests/fixtures/interactive-cli.ts', interactiveExecutablePath],
    ['tests/fixtures/update-executable.ts', updateExecutableProbePath],
  ]) {
    const result = await run([
      'bun',
      'build',
      source,
      '--compile',
      `--outfile=${output}`,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(`Could not build ${source}:\n${result.stderr}`);
    }
  }
}, 120_000);

afterAll(async () => {
  await rm(temporaryDirectory, { force: true, recursive: true });
});

test('output.ts is the sole source output boundary', async () => {
  expect(
    await sourceFilesMatching(/process\.(?:stdout|stderr)\.write/u)
  ).toEqual(['src/output.ts']);
  expect(await sourceFilesMatching(/from 'node:readline\/promises'/u)).toEqual([
    'src/output.ts',
  ]);
});

test('compiled runtime resolves its own executable path', async () => {
  expect(await run([updateExecutableProbePath])).toEqual({
    stdout: `${updateExecutableProbePath}\n`,
    stderr: '',
    exitCode: 0,
  });
});

test('source update refuses to replace the Bun runtime', async () => {
  expect(await run(['bun', 'src/cli.ts', 'update'])).toEqual({
    stdout: '',
    stderr:
      'Cannot update from a source invocation; use the compiled Tickets executable\n',
    exitCode: 2,
  });
});

describe.each([
  ['Bun entry point', () => ['bun', 'src/cli.ts']],
  ['native executable', () => [executablePath]],
])('%s', (_name, getCommand) => {
  test('--help prints the complete help text', async () => {
    expect(await run([...getCommand(), '--help'])).toEqual({
      stdout: helpOutput,
      stderr: '',
      exitCode: 0,
    });
  }, 15_000);

  test('update help exposes the explicit updater', async () => {
    expect(await run([...getCommand(), 'update', '--help'])).toEqual({
      stdout: `Usage: tickets update [options]

update Tickets CLI to latest version

Options:
  -h, --help  display help for command
`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('shows the absolute path before local and cross-project documents', async () => {
    const workspace = await mkdtemp(join(temporaryDirectory, 'show-path-'));
    const localPath = join(workspace, 'alpha-project', 'done', '001-local.md');
    const crossProjectPath = join(
      workspace,
      'beta-project',
      'in-progress',
      '002-cross-project.md'
    );
    const localDocument = '---\nTags: []\n---\nLocal document\n';
    const crossProjectDocument = '---\nTags: []\n---\nCross-project document\n';
    await Promise.all([
      mkdir(join(workspace, 'alpha-project', 'done'), { recursive: true }),
      mkdir(join(workspace, 'beta-project', 'in-progress'), {
        recursive: true,
      }),
    ]);
    await Promise.all([
      writeFile(localPath, localDocument),
      writeFile(crossProjectPath, crossProjectDocument),
    ]);
    const command = [
      ...getCommand(),
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
      'show',
    ];

    for (const selector of ['001-local', '001']) {
      expect(await run([...command, selector])).toEqual({
        stdout: `${localPath}\n${localDocument}`,
        stderr: '',
        exitCode: 0,
      });
    }
    for (const selector of [
      'beta-project/002-cross-project',
      'beta-project/002',
    ]) {
      expect(await run([...command, selector])).toEqual({
        stdout: `${crossProjectPath}\n${crossProjectDocument}`,
        stderr: '',
        exitCode: 0,
      });
    }
  });

  test('worker mode dispatches before normal CLI parsing', async () => {
    expect(await run([...getCommand(), '--update-worker'])).toEqual({
      stdout: '',
      stderr: '',
      exitCode: 0,
    });
  });
  test('search status scopes parsing, unions repeats, and documents its semantics', async () => {
    const cwd = await mkdtemp(join(temporaryDirectory, 'status-search-'));
    const workspace = join(cwd, 'workspace');
    const projectPath = join(workspace, 'alpha-project');
    const todoPath = join(projectPath, 'todo');
    const progressPath = join(projectPath, 'in-progress');
    const donePath = join(projectPath, 'done');
    const todoTicket = join(todoPath, '001-todo.md');
    const progressTicket = join(progressPath, '002-progress.md');
    const malformedTicket = join(donePath, '003-malformed.md');
    await mkdir(todoPath, { recursive: true });
    await mkdir(progressPath);
    await mkdir(donePath);
    await writeFile(todoTicket, '---\nTags: []\n---\n');
    await writeFile(progressTicket, '---\nTags: []\n---\n');
    await writeFile(malformedTicket, '---\nTags: [broken\n---\n');
    const base = [
      ...getCommand(),
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
      'search',
    ];

    expect(await run([...base, '--status', 'todo'])).toEqual({
      stdout: `todo\t001-todo\t${todoTicket}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(
      await run([...base, '--status', 'todo', '--status', 'in-progress'])
    ).toEqual({
      stdout: `todo\t001-todo\t${todoTicket}\nin-progress\t002-progress\t${progressTicket}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run(base)).toEqual({
      stdout: `todo\t001-todo\t${todoTicket}\nin-progress\t002-progress\t${progressTicket}\n`,
      stderr: `${malformedTicket}\tFlow sequence in block collection must be sufficiently indented and end with a ]\n`,
      exitCode: 2,
    });
    expect(await run([...base, '--status', 'missing'])).toEqual({
      stdout: '',
      stderr: 'Status not found: missing\n',
      exitCode: 2,
    });
    expect(await run([...getCommand(), 'search', '--help'])).toEqual({
      stdout: searchHelpOutput,
      stderr: '',
      exitCode: 0,
    });
  }, 15_000);

  test('creates a ticket from the exact reported human description command', async () => {
    const fixtureName = _name.toLowerCase().replaceAll(' ', '-');
    const home = join(
      temporaryDirectory,
      `${fixtureName}-human-description-home`
    );
    const workspace = join(home, '.local', 'state', 'tickets');
    const projectPath = join(workspace, 'human-description-project');
    const repository = join(
      temporaryDirectory,
      `${fixtureName}-human-description-repository`
    );
    await Promise.all([
      mkdir(join(projectPath, 'todo'), { recursive: true }),
      mkdir(join(projectPath, 'in-progress'), { recursive: true }),
      mkdir(join(projectPath, 'done'), { recursive: true }),
      mkdir(repository),
    ]);
    await writeFile(
      join(projectPath, 'project.md'),
      '---\nDefault-Status: todo\nGit-Repo: https://example.com/owner/human-description.git\n---\n'
    );
    await git(repository, ['init']);
    await git(repository, [
      'remote',
      'add',
      'origin',
      'git@example.com:owner/human-description.git',
    ]);
    const command = getCommand().map((argument, index) =>
      index === 1 && argument === 'src/cli.ts'
        ? resolve(repositoryRoot, argument)
        : argument
    );
    const createdPath = join(
      projectPath,
      'todo',
      '001-fix-incorrect-assigned-to-error.md'
    );

    expect(
      await run([...command, 'create', 'fix incorrect Assigned-To error'], {
        cwd: repository,
        env: { HOME: home },
      })
    ).toEqual({ stdout: `${createdPath}\n`, stderr: '', exitCode: 0 });
    expect(await Bun.file(createdPath).exists()).toBe(true);
  });

  test('normalizes rename input and rejects collisions, empty descriptions, and punctuation-only descriptions', async () => {
    const fixtureName = _name.toLowerCase().replaceAll(' ', '-');
    const workspace = join(
      temporaryDirectory,
      `${fixtureName}-description-boundaries`
    );
    const projectPath = join(workspace, 'alpha-project');
    const todo = join(projectPath, 'todo');
    const done = join(projectPath, 'done');
    await Promise.all([
      mkdir(todo, { recursive: true }),
      mkdir(join(projectPath, 'in-progress'), { recursive: true }),
      mkdir(done, { recursive: true }),
    ]);
    await writeFile(
      join(projectPath, 'project.md'),
      '---\nDefault-Status: todo\nGit-Repo:\n---\n'
    );
    const sourcePath = join(todo, '001-original.md');
    const renameCollisionPath = join(done, '001-normalized-name.md');
    const createCollisionPath = join(todo, '002-normalized-name.md');
    await writeFile(sourcePath, ticketSource);
    await writeFile(renameCollisionPath, ticketSource);
    await mkdir(createCollisionPath);
    const command = [
      ...getCommand(),
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
    ];

    expect(await run([...command, 'create', ' Normalized NAME!!! '])).toEqual({
      stdout: '',
      stderr: `Resource already exists: ${createCollisionPath}\n`,
      exitCode: 2,
    });
    expect(
      await run([...command, 'rename', '001-original', ' Normalized NAME!!! '])
    ).toEqual({
      stdout: '',
      stderr: `Resource already exists: ${renameCollisionPath}\n`,
      exitCode: 2,
    });
    const renamedPath = join(todo, '001-cafe-deja-vu.md');
    expect(
      await run([...command, 'rename', '001-original', 'Café déjà vu'])
    ).toEqual({ stdout: `${renamedPath}\n`, stderr: '', exitCode: 0 });
    const dependentPath = join(todo, '003-dependent.md');
    const dependentSource =
      '---\nParent: 001-cafe-deja-vu\nBlocked-By: [001-cafe-deja-vu]\n---\n';
    await writeFile(dependentPath, dependentSource);
    const expectedTodoEntries = (await readdir(todo)).toSorted();
    for (const description of ['', '!!!']) {
      for (const arguments_ of [
        ['create', description],
        ['rename', '001-cafe-deja-vu', description],
      ]) {
        expect(await run([...command, ...arguments_])).toEqual({
          stdout: '',
          stderr: `Invalid ticket description name: ${description}\n`,
          exitCode: 2,
        });
      }
      expect((await readdir(todo)).toSorted()).toEqual(expectedTodoEntries);
      expect(await readFile(renamedPath, 'utf8')).toBe(ticketSource);
      expect(await readFile(dependentPath, 'utf8')).toBe(dependentSource);
      expect(await readFile(renameCollisionPath, 'utf8')).toBe(ticketSource);
      expect(await readdir(createCollisionPath)).toEqual([]);
    }
    expect(await Bun.file(sourcePath).exists()).toBe(false);
  });

  test('creates and exactly searches human assignee names', async () => {
    const workspace = join(
      await mkdtemp(join(temporaryDirectory, 'human-assignee-')),
      'workspace'
    );
    const projectPath = join(workspace, 'alpha-project');
    const todoPath = join(projectPath, 'todo');
    const piPath = join(todoPath, '001-pi-ticket.md');
    await mkdir(todoPath, { recursive: true });
    await writeFile(
      join(projectPath, 'project.md'),
      '---\nDefault-Status: todo\n---\n'
    );
    await writeFile(piPath, '---\nAssigned-To: Pi\n---\n');
    const base = [
      ...getCommand(),
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
    ];

    expect(await run([...base, 'search', '--assigned-to', 'Pi'])).toEqual({
      stdout: `todo\t001-pi-ticket\t${piPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run([...base, 'search', '--assigned-to', 'pi'])).toEqual({
      stdout: '',
      stderr: '',
      exitCode: 0,
    });

    const eliPath = join(todoPath, '002-eli-ticket.md');
    expect(
      await run([...base, 'create', 'eli-ticket', '--assign', 'Eli Oshinsky'])
    ).toEqual({ stdout: `${eliPath}\n`, stderr: '', exitCode: 0 });
    expect(await readFile(eliPath, 'utf8')).toContain(
      'Assigned-To: Eli Oshinsky\n'
    );
    expect(
      await run([...base, 'search', '--assigned-to', 'Eli Oshinsky'])
    ).toEqual({
      stdout: `todo\t002-eli-ticket\t${eliPath}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('standard version options print only the package version', async () => {
    for (const option of ['-V', '--version']) {
      expect(await run([...getCommand(), option])).toEqual({
        stdout: `${version}\n`,
        stderr: '',
        exitCode: 0,
      });
    }
  });

  test('-v is not a version option', async () => {
    expect(await run([...getCommand(), '-v'])).toEqual({
      stdout: '',
      stderr: "error: unknown option '-v'\n",
      exitCode: 2,
    });
  });

  test('a missing --target value is a usage failure', async () => {
    expect(
      await run([...getCommand(), 'skill', 'install', '--target'])
    ).toEqual({
      stdout: '',
      stderr: "error: option '--target <path>' argument missing\n",
      exitCode: 2,
    });
  });

  test('an unknown option is a one-line usage failure', async () => {
    expect(await run([...getCommand(), 'skill', 'install', '--targt'])).toEqual(
      {
        stdout: '',
        stderr: "error: unknown option '--targt'\n",
        exitCode: 2,
      }
    );
  });

  for (const jsonCase of unauthorizedJsonCommands) {
    test(`${jsonCase.name} rejects --json before performing any operation`, async () => {
      const sandbox = await mkdtemp(
        join(temporaryDirectory, 'json-restriction-')
      );
      const workspace = join(sandbox, 'workspace');
      const projectPath = join(workspace, 'alpha-project');
      const todoPath = join(projectPath, 'todo');
      const donePath = join(projectPath, 'done');
      const ticketPath = join(todoPath, '001-original.md');
      const projectSource =
        '---\nDefault-Status: todo\nGit-Repo:\n---\nProject body\n';
      const skillTarget = join(sandbox, 'skill-target');
      await mkdir(todoPath, { recursive: true });
      await mkdir(donePath);
      await writeFile(join(projectPath, 'project.md'), projectSource);
      await writeFile(ticketPath, ticketSource);

      expect(
        await run([
          ...getCommand(),
          ...jsonCase.arguments(workspace, skillTarget),
        ])
      ).toEqual({
        stdout: '',
        stderr: "error: unknown option '--json'\n",
        exitCode: 2,
      });

      expect(await readdir(sandbox)).toEqual(['workspace']);
      expect(await readdir(workspace)).toEqual(['alpha-project']);
      expect((await readdir(projectPath)).toSorted()).toEqual([
        'done',
        'project.md',
        'todo',
      ]);
      expect(await readdir(todoPath)).toEqual(['001-original.md']);
      expect(await readdir(donePath)).toEqual([]);
      expect(await readFile(join(projectPath, 'project.md'), 'utf8')).toBe(
        projectSource
      );
      expect(await readFile(ticketPath, 'utf8')).toBe(ticketSource);
    });
  }

  test('installs the exact bundled bytes into an override target', async () => {
    const target = join(temporaryDirectory, `${_name}-override`, 'tickets');
    const installedPath = resolve(target, 'SKILL.md');

    expect(
      await run([...getCommand(), 'skill', 'install', '--target', target])
    ).toEqual({
      stdout: `${installedPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await readFile(installedPath)).toEqual(await readFile(assetPath));
  });

  test('uses the default target beneath the home directory', async () => {
    const home = join(temporaryDirectory, `${_name}-home`);
    const installedPath = join(home, '.agents/skills/tickets/SKILL.md');

    expect(
      await run([...getCommand(), 'skill', 'install'], { env: { HOME: home } })
    ).toEqual({
      stdout: `${installedPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await readFile(installedPath)).toEqual(await readFile(assetPath));
  });
});

test('lint covers every finding code and a clean JSON run through the CLI', async () => {
  const workspace = join(temporaryDirectory, 'lint-workspace');
  const cases = await createLintWorkspace(workspace);
  let observedCodes = new Set<string>();
  const outputs = new Map<string, string>();

  for (const lintCase of cases) {
    const result = await run([
      'bun',
      'src/cli.ts',
      '--workspace',
      workspace,
      '--project',
      lintCase.project,
      'lint',
    ]);
    outputs.set(lintCase.project, result.stdout);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(lintCase.codes.length === 0 ? 0 : 1);
    const codes = result.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t')[1]);
    observedCodes = new Set([...observedCodes, ...codes]);
    expect(codes.toSorted()).toEqual([...lintCase.codes].toSorted());
  }

  expect(outputs.get('invalid-default')).toBe(
    `${join(workspace, 'invalid-default', 'project.md')}\tinvalid-default-status\tDefault-Status must be one normalized status name\n`
  );
  expect(observedCodes.size).toBe(19);

  const repository = join(temporaryDirectory, 'lint-repository');
  await mkdir(repository);
  expect(await run(['git', 'init'], { cwd: repository })).toMatchObject({
    exitCode: 0,
  });
  expect(
    await run(
      ['git', 'remote', 'add', 'origin', 'git@example.com:clean/repo.git'],
      { cwd: repository }
    )
  ).toMatchObject({ exitCode: 0 });
  expect(
    await run(
      [
        'bun',
        resolve(repositoryRoot, 'src/cli.ts'),
        '--workspace',
        workspace,
        'lint',
      ],
      { cwd: repository }
    )
  ).toEqual({ stdout: '', stderr: '', exitCode: 0 });

  expect(
    await run([
      'bun',
      'src/cli.ts',
      '--workspace',
      workspace,
      '--project',
      'clean-project',
      'lint',
      '--json',
    ])
  ).toEqual({
    stdout: '{\n  "project": "clean-project",\n  "violations": []\n}\n',
    stderr: '',
    exitCode: 0,
  });

  const invalidDefaultPath = join(workspace, 'invalid-default', 'project.md');
  expect(
    await run([
      'bun',
      'src/cli.ts',
      '--workspace',
      workspace,
      '--project',
      'invalid-default',
      'lint',
      '--json',
    ])
  ).toEqual({
    stdout: `${JSON.stringify(
      {
        project: 'invalid-default',
        violations: [
          {
            path: invalidDefaultPath,
            code: 'invalid-default-status',
            message: 'Default-Status must be one normalized status name',
          },
        ],
      },
      null,
      2
    )}\n`,
    stderr: '',
    exitCode: 1,
  });
}, 20_000);

test('the CLI boundary renders an injected unexpected command failure', async () => {
  expect(
    await run(['bun', 'tests/fixtures/unexpected-cli.ts', 'status', 'list'], {
      env: { HOME: isolatedHome(), TICKETS_TEST_UNEXPECTED: 'command' },
    })
  ).toEqual({
    stdout: '',
    stderr: 'Unexpected failure: command failed unexpectedly with context\n',
    exitCode: 2,
  });
});

test('an arbitrary CommanderError from a command reaches the CLI boundary', async () => {
  expect(
    await run(['bun', 'tests/fixtures/unexpected-cli.ts', 'status', 'list'], {
      env: { HOME: isolatedHome(), TICKETS_TEST_UNEXPECTED: 'commander' },
    })
  ).toEqual({
    stdout: '',
    stderr: 'Unexpected failure: command exploded\n',
    exitCode: 2,
  });
});

test('a rejected skill confirmation reaches the CLI boundary', async () => {
  const target = join(temporaryDirectory, 'rejected-confirmation', 'tickets');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'SKILL.md'), 'keep me');

  expect(
    await run(
      [
        'bun',
        'tests/fixtures/unexpected-cli.ts',
        'skill',
        'install',
        '--target',
        target,
      ],
      { env: { TICKETS_TEST_UNEXPECTED: 'confirmation' } }
    )
  ).toEqual({
    stdout: '',
    stderr: 'Unexpected failure: confirmation unavailable\n',
    exitCode: 2,
  });
  expect(await readFile(join(target, 'SKILL.md'), 'utf8')).toBe('keep me');
});

test('lint reports selection failures only on stderr with exit status 2', async () => {
  expect(
    await run(
      [
        'bun',
        resolve(repositoryRoot, 'src/cli.ts'),
        '--workspace',
        join(temporaryDirectory, 'missing-workspace'),
        'lint',
      ],
      { cwd: temporaryDirectory }
    )
  ).toEqual({
    stdout: '',
    stderr:
      'Cannot discover a project: the current directory is not in a Git worktree; use --project.\n',
    exitCode: 2,
  });
});

test('broken references fail only when followed and do not block unrelated operations', async () => {
  const workspace = join(temporaryDirectory, 'broken-reference-boundary');
  const alphaPath = join(workspace, 'alpha-project');
  const alphaTodo = join(alphaPath, 'todo');
  const betaPath = join(workspace, 'beta-project');
  const betaTodo = join(betaPath, 'todo');
  const brokenPath = join(alphaTodo, '001-broken-metadata.md');
  const healthyPath = join(alphaTodo, '002-healthy.md');
  const brokenSource =
    '---\nAssigned-To:\nTags: [broken]\nParent: 999-local-only\nBlocked-By: [beta-project/998-cross-project-missing]\n---\nBroken references remain visible\n';
  const healthySource =
    '---\nAssigned-To:\nTags: [healthy]\nParent:\nBlocked-By: []\n---\nHealthy ticket\n';
  const peerSource =
    '---\nAssigned-To:\nTags: []\nParent:\nBlocked-By: []\n---\nPeer ticket\n';
  await Promise.all([
    mkdir(join(alphaPath, 'done'), { recursive: true }),
    mkdir(alphaTodo, { recursive: true }),
    mkdir(betaTodo, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(
      join(alphaPath, 'project.md'),
      '---\nDefault-Status: todo\nGit-Repo:\n---\n'
    ),
    writeFile(
      join(betaPath, 'project.md'),
      '---\nDefault-Status: todo\nGit-Repo:\n---\n'
    ),
    writeFile(brokenPath, brokenSource),
    writeFile(healthyPath, healthySource),
    writeFile(join(betaTodo, '999-local-only.md'), peerSource),
  ]);
  const cli = ['bun', 'src/cli.ts', '--workspace', workspace];
  const alpha = [...cli, '--project', 'alpha-project'];

  expect(await run([...alpha, 'show', '999-local-only'])).toEqual({
    stdout: '',
    stderr: 'Ticket not found: 999-local-only\n',
    exitCode: 2,
  });
  expect(
    await run([...cli, 'show', 'beta-project/998-cross-project-missing'])
  ).toEqual({
    stdout: '',
    stderr: 'Ticket not found: beta-project/998-cross-project-missing\n',
    exitCode: 2,
  });

  expect(await run([...alpha, 'show', '002-healthy'])).toEqual({
    stdout: `${healthyPath}\n${healthySource}`,
    stderr: '',
    exitCode: 0,
  });
  expect(await run([...alpha, 'list', 'todo'])).toEqual({
    stdout: `todo\t001-broken-metadata\t${brokenPath}\ntodo\t002-healthy\t${healthyPath}\n`,
    stderr: '',
    exitCode: 0,
  });
  expect(await run([...alpha, 'search', '--tag', 'healthy'])).toEqual({
    stdout: `todo\t002-healthy\t${healthyPath}\n`,
    stderr: '',
    exitCode: 0,
  });

  const createdPath = join(alphaTodo, '003-created.md');
  expect(await run([...alpha, 'create', 'created'])).toEqual({
    stdout: `${createdPath}\n`,
    stderr: '',
    exitCode: 0,
  });
  const renamedPath = join(alphaTodo, '002-renamed.md');
  expect(await run([...alpha, 'rename', '002-healthy', 'renamed'])).toEqual({
    stdout: `${renamedPath}\n`,
    stderr: '',
    exitCode: 0,
  });
  expect(await readFile(brokenPath, 'utf8')).toBe(brokenSource);

  expect(await run([...alpha, 'lint'])).toEqual({
    stdout:
      `${brokenPath}\tbroken-blocker-reference\tBlocker reference does not resolve to exactly one ticket: beta-project/998-cross-project-missing\n` +
      `${brokenPath}\tbroken-parent-reference\tParent reference does not resolve to exactly one ticket: 999-local-only\n`,
    stderr: '',
    exitCode: 1,
  });
  expect(await run([...cli, '--project', 'beta-project', 'lint'])).toEqual({
    stdout: '',
    stderr: '',
    exitCode: 0,
  });
}, 20_000);

describe('read-only commands', () => {
  test('uses createProgram configured cwd for Git project selection', async () => {
    const repository = await mkdtemp(
      join(temporaryDirectory, 'read-configured-cwd-')
    );
    const workspace = join(repository, 'workspace');
    const projectPath = join(workspace, 'configured-project');
    const statusPath = join(projectPath, 'todo');
    await mkdir(statusPath, { recursive: true });
    await writeFile(
      join(projectPath, 'project.md'),
      '---\nDefault-Status: todo\nGit-Repo: https://configured.example/owner/repo.git\n---\n'
    );
    await git(repository, ['init']);
    await git(repository, [
      'remote',
      'add',
      'origin',
      'https://configured.example/owner/repo.git',
    ]);

    const output = await captureProcessOutput(async () => {
      await createProgram({ cwd: repository }).parseAsync([
        'node',
        'tickets',
        '--workspace',
        workspace,
        'status',
        'list',
      ]);
    });
    expect(output).toEqual({
      stdout: `todo\t${statusPath}\n`,
      stderr: '',
      exitCode: undefined,
    });
  });

  test('discovers the selected project from a real Git origin', async () => {
    const cwd = await mkdtemp(join(temporaryDirectory, 'read-git-selection-'));
    const workspace = join(cwd, 'workspace');
    const projectPath = join(workspace, 'alpha-project');
    const todoPath = join(projectPath, 'todo');
    const ticketPath = join(todoPath, '001-selected.md');
    const ticketSource = '---\nTags: [selected]\n---\nSelected by Git\n';
    await mkdir(todoPath, { recursive: true });
    await mkdir(join(workspace, 'unrelated-project'));
    await mkdir(join(workspace, 'malformed-project'));
    await writeFile(
      join(workspace, 'malformed-project', 'project.md'),
      'not YAML front matter\n'
    );
    await writeFile(
      join(projectPath, 'project.md'),
      '---\nDefault-Status: todo\nGit-Repo: git@example.com:OWNER/REPO.git\n---\n'
    );
    await writeFile(ticketPath, ticketSource);
    await git(cwd, ['init']);
    await git(cwd, [
      'remote',
      'add',
      'origin',
      'https://example.com/owner/repo.git',
    ]);

    const base = [
      'bun',
      join(repositoryRoot, 'src/cli.ts'),
      '--workspace',
      workspace,
    ];
    expect(await run([...base, 'status', 'list'], { cwd })).toEqual({
      stdout: `todo\t${todoPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run([...base, 'show', '001-selected'], { cwd })).toEqual({
      stdout: `${ticketPath}\n${ticketSource}`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run([...base, 'list', 'todo'], { cwd })).toEqual({
      stdout: `todo\t001-selected\t${ticketPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(
      await run([...base, 'search', '--tag', 'selected'], { cwd })
    ).toEqual({
      stdout: `todo\t001-selected\t${ticketPath}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('shows a cross-project reference without selecting a project', async () => {
    const cwd = await mkdtemp(join(temporaryDirectory, 'read-cross-project-'));
    const workspace = join(cwd, 'workspace');
    const statusPath = join(workspace, 'beta-project', 'todo');
    const ticketPath = join(statusPath, '001-cross-project.md');
    const source = '---\nTags: []\n---\nCross project\n';
    await mkdir(statusPath, { recursive: true });
    await writeFile(ticketPath, source);
    const base = [
      'bun',
      join(repositoryRoot, 'src/cli.ts'),
      '--workspace',
      workspace,
      'show',
    ];

    expect(
      await run([...base, 'beta-project/001-cross-project'], { cwd })
    ).toEqual({
      stdout: `${ticketPath}\n${source}`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run([...base, 'BAD'], { cwd })).toEqual({
      stdout: '',
      stderr: 'Invalid ticket selector: BAD\n',
      exitCode: 2,
    });
  });

  test('lists projects and statuses in plain text and JSON from an isolated workspace', async () => {
    const cwd = await mkdtemp(join(temporaryDirectory, 'read-listings-'));
    const workspace = join(cwd, 'workspace');
    const projectPath = join(workspace, 'alpha-project');
    await mkdir(join(projectPath, 'todo'), { recursive: true });
    await mkdir(join(projectPath, 'done'));

    expect(
      await run(
        [
          'bun',
          join(repositoryRoot, 'src/cli.ts'),
          '--workspace',
          workspace,
          'project',
          'list',
        ],
        { cwd }
      )
    ).toEqual({
      stdout: `alpha-project\t${projectPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(
      await run(
        [
          'bun',
          join(repositoryRoot, 'src/cli.ts'),
          '--workspace',
          workspace,
          'project',
          'list',
          '--json',
        ],
        { cwd }
      )
    ).toEqual({
      stdout: `${JSON.stringify(
        { projects: [{ name: 'alpha-project', path: projectPath }] },
        null,
        2
      )}\n`,
      stderr: '',
      exitCode: 0,
    });
    const statusCommand = [
      'bun',
      join(repositoryRoot, 'src/cli.ts'),
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
      'status',
      'list',
    ];
    expect(await run(statusCommand, { cwd })).toEqual({
      stdout: `done\t${join(projectPath, 'done')}\ntodo\t${join(projectPath, 'todo')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run([...statusCommand, '--json'], { cwd })).toEqual({
      stdout: `${JSON.stringify(
        {
          project: 'alpha-project',
          statuses: [
            { name: 'done', path: join(projectPath, 'done') },
            { name: 'todo', path: join(projectPath, 'todo') },
          ],
        },
        null,
        2
      )}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('lists the configured default status when status is omitted', async () => {
    const cwd = await mkdtemp(join(temporaryDirectory, 'default-listing-'));
    const workspace = join(cwd, 'workspace');
    const projectPath = join(workspace, 'alpha-project');
    const todoPath = join(projectPath, 'todo');
    const backlogPath = join(projectPath, 'backlog');
    const todoTicket = join(todoPath, '001-todo.md');
    const backlogTicket = join(backlogPath, '002-backlog.md');
    await mkdir(todoPath, { recursive: true });
    await mkdir(backlogPath);
    await writeFile(
      join(projectPath, 'project.md'),
      '---\nDefault-Status: backlog\n---\n'
    );
    await writeFile(todoTicket, '---\n---\n');
    await writeFile(backlogTicket, '---\n---\n');
    const base = [
      'bun',
      join(repositoryRoot, 'src/cli.ts'),
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
      'list',
    ];

    expect(await run(base, { cwd })).toEqual({
      stdout: `backlog\t002-backlog\t${backlogTicket}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run([...base, '--json'], { cwd })).toEqual({
      stdout: `${JSON.stringify(
        {
          project: 'alpha-project',
          tickets: [
            {
              name: '002-backlog',
              status: 'backlog',
              path: backlogTicket,
              assignedTo: null,
              tags: [],
              parent: null,
              blockedBy: [],
            },
          ],
        },
        null,
        2
      )}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('allows an explicit Embedded Project status with an invalid default', async () => {
    const cwd = await mkdtemp(join(temporaryDirectory, 'embedded-listing-'));
    const projectPath = join(cwd, '.tickets');
    const projectMetadataPath = join(projectPath, 'project.md');
    const todoPath = join(projectPath, 'todo');
    const ticketPath = join(todoPath, '001-explicit.md');
    await mkdir(todoPath, { recursive: true });
    await writeFile(
      projectMetadataPath,
      '---\nDefault-Status: Not-Normalized\n---\n'
    );
    await writeFile(ticketPath, '---\n---\n');
    const command = ['bun', join(repositoryRoot, 'src/cli.ts'), 'list', 'todo'];

    expect(await run(command, { cwd })).toEqual({
      stdout: `todo\t001-explicit\t${ticketPath}\n`,
      stderr: '',
      exitCode: 0,
    });

    await writeFile(projectMetadataPath, '---\nTags: [broken\n---\n');
    const malformed = await run(command, { cwd });
    expect(malformed.stdout).toBe('');
    expect(malformed.stderr.length).toBeGreaterThan(0);
    expect(malformed.exitCode).toBe(2);

    await writeFile(
      projectMetadataPath,
      '---\nDefault-Status: Not-Normalized\nGit-Repo: 42\n---\n'
    );
    expect(await run(command, { cwd })).toEqual({
      stdout: '',
      stderr: 'Git-Repo is not a supported remote\n',
      exitCode: 2,
    });

    await rm(projectMetadataPath);
    const missing = await run(command, { cwd });
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toContain(projectMetadataPath);
    expect(missing.exitCode).toBe(2);
  });

  test('shows, lists, and searches tickets with exact plain and JSON output', async () => {
    const cwd = await mkdtemp(join(temporaryDirectory, 'read-tickets-'));
    const workspace = join(cwd, 'workspace');
    const projectPath = join(workspace, 'alpha-project');
    const todoPath = join(projectPath, 'todo');
    const donePath = join(projectPath, 'done');
    const firstPath = join(todoPath, '010-first.md');
    const secondPath = join(donePath, '002-second.md');
    const firstSource =
      '---\nAssigned-To: pi\nTags: [task, urgent]\nParent: 001-parent\nBlocked-By: [002-blocker]\n---\n# First\n';
    await mkdir(todoPath, { recursive: true });
    await mkdir(donePath);
    await writeFile(
      join(projectPath, 'project.md'),
      '---\nDefault-Status: todo\n---\n'
    );
    await writeFile(firstPath, firstSource);
    await writeFile(
      secondPath,
      '---\nAssigned-To:\nTags: []\nParent:\nBlocked-By: []\n---\n'
    );
    const base = [
      'bun',
      join(repositoryRoot, 'src/cli.ts'),
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
    ];

    expect(await run([...base, 'show', '010-first'], { cwd })).toEqual({
      stdout: `${firstPath}\n${firstSource}`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run([...base, 'list', 'todo'], { cwd })).toEqual({
      stdout: `todo\t010-first\t${firstPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run([...base, 'list'], { cwd })).toEqual({
      stdout: `todo\t010-first\t${firstPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run([...base, 'list', '--json'], { cwd })).toEqual({
      stdout: `${JSON.stringify(
        {
          project: 'alpha-project',
          tickets: [
            {
              name: '010-first',
              status: 'todo',
              path: firstPath,
              assignedTo: 'pi',
              tags: ['task', 'urgent'],
              parent: '001-parent',
              blockedBy: ['002-blocker'],
            },
          ],
        },
        null,
        2
      )}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run([...base, 'list', 'todo', '--json'], { cwd })).toEqual({
      stdout: `${JSON.stringify(
        {
          project: 'alpha-project',
          tickets: [
            {
              name: '010-first',
              status: 'todo',
              path: firstPath,
              assignedTo: 'pi',
              tags: ['task', 'urgent'],
              parent: '001-parent',
              blockedBy: ['002-blocker'],
            },
          ],
        },
        null,
        2
      )}\n`,
      stderr: '',
      exitCode: 0,
    });
    await writeFile(
      join(projectPath, 'project.md'),
      '---\nDefault-Status: Not-Normalized\n---\n'
    );
    expect(await run([...base, 'list', 'todo'], { cwd })).toEqual({
      stdout: `todo\t010-first\t${firstPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await run([...base, 'list'], { cwd })).toEqual({
      stdout: '',
      stderr: 'Project Default-Status must be a normalized status name\n',
      exitCode: 2,
    });
    await writeFile(
      join(projectPath, 'project.md'),
      '---\nDefault-Status: todo\n---\n'
    );

    expect(
      await run(
        [
          ...base,
          'search',
          '--tag',
          'task',
          '--tag',
          'urgent',
          '--assigned-to',
          'pi',
          '--blocked-by',
          '002-blocker',
          '--json',
        ],
        { cwd }
      )
    ).toEqual({
      stdout: `${JSON.stringify(
        {
          project: 'alpha-project',
          tickets: [
            {
              name: '010-first',
              status: 'todo',
              path: firstPath,
              assignedTo: 'pi',
              tags: ['task', 'urgent'],
              parent: '001-parent',
              blockedBy: ['002-blocker'],
            },
          ],
        },
        null,
        2
      )}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(
      await run([...base, 'search', '--status', 'missing'], { cwd })
    ).toEqual({
      stdout: '',
      stderr: 'Status not found: missing\n',
      exitCode: 2,
    });
    expect(
      await run([...base, 'search', '--status', 'todo', '--status', 'done'], {
        cwd,
      })
    ).toEqual({
      stdout: `done\t002-second\t${secondPath}\ntodo\t010-first\t${firstPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    for (const repeated of [
      ['--assigned-to', 'pi', '--assigned-to', 'someone-else'],
      ['--parent', '001-parent', '--parent', '002-other'],
    ]) {
      expect(await run([...base, 'search', ...repeated], { cwd })).toEqual({
        stdout: '',
        stderr: '',
        exitCode: 0,
      });
    }
    expect(
      await run([...base, 'search', '--unassigned', '--unblocked'], { cwd })
    ).toEqual({
      stdout: '',
      stderr: '',
      exitCode: 0,
    });
  }, 15_000);

  test('retains partial output, reports malformed files, and rejects conflicting criteria', async () => {
    const cwd = await mkdtemp(join(temporaryDirectory, 'read-partial-'));
    const workspace = join(cwd, 'workspace');
    const statusPath = join(workspace, 'alpha-project', 'todo');
    const validPath = join(statusPath, '001-valid.md');
    const malformedPath = join(statusPath, '002-malformed.md');
    await mkdir(statusPath, { recursive: true });
    await mkdir(join(workspace, 'alpha-project', 'done'));
    await writeFile(validPath, '---\nTags: []\n---\n');
    await writeFile(malformedPath, '---\nTags: [broken\n---\n');
    const base = [
      'bun',
      join(repositoryRoot, 'src/cli.ts'),
      '--workspace',
      workspace,
      '--project',
      'alpha-project',
    ];

    const malformedDiagnostic = `${malformedPath}\tFlow sequence in block collection must be sufficiently indented and end with a ]\n`;
    expect(await run([...base, 'list', 'todo'], { cwd })).toEqual({
      stdout: `todo\t001-valid\t${validPath}\n`,
      stderr: malformedDiagnostic,
      exitCode: 2,
    });
    expect(
      await run([...base, 'search', '--status', 'done', '--json'], { cwd })
    ).toEqual({
      stdout: `${JSON.stringify(
        { project: 'alpha-project', tickets: [] },
        null,
        2
      )}\n`,
      stderr: '',
      exitCode: 0,
    });

    expect(
      await run([...base, 'search', '--assigned-to', 'pi', '--unassigned'], {
        cwd,
      })
    ).toEqual({
      stdout: '',
      stderr: '--assigned-to and --unassigned cannot be used together\n',
      exitCode: 2,
    });
  });
});

describe('resource creation commands', () => {
  test('initializes an Embedded Project in the current directory', async () => {
    const root = join(temporaryDirectory, 'Large Research Project');
    const projectPath = join(root, '.tickets');
    await mkdir(root);

    expect(
      await run(['bun', resolve(repositoryRoot, 'src/cli.ts'), 'init'], {
        cwd: root,
      })
    ).toEqual({ stdout: `${projectPath}\n`, stderr: '', exitCode: 0 });
    expect((await readdir(projectPath)).sort()).toEqual([
      'done',
      'in-progress',
      'project.md',
      'todo',
    ]);
    expect(await readFile(join(projectPath, 'project.md'), 'utf8')).toBe(
      '---\nDefault-Status: todo\nGit-Repo:\n---\n'
    );
  });

  test('initializes an Embedded Project with a custom default status', async () => {
    const root = join(temporaryDirectory, 'custom-embedded');
    const projectPath = join(root, '.tickets');
    await mkdir(root);

    expect(
      await run(
        [
          'bun',
          resolve(repositoryRoot, 'src/cli.ts'),
          'init',
          '--default-status',
          'backlog',
        ],
        { cwd: root }
      )
    ).toEqual({ stdout: `${projectPath}\n`, stderr: '', exitCode: 0 });
    expect((await readdir(projectPath)).sort()).toEqual([
      'backlog',
      'done',
      'in-progress',
      'project.md',
    ]);
  });

  test('does not overwrite an existing Embedded Project directory', async () => {
    const root = join(temporaryDirectory, 'existing-embedded');
    const projectPath = join(root, '.tickets');
    const sentinel = join(projectPath, 'keep.txt');
    await mkdir(projectPath, { recursive: true });
    await writeFile(sentinel, 'keep');

    const result = await run(
      ['bun', resolve(repositoryRoot, 'src/cli.ts'), 'init'],
      { cwd: root }
    );
    expect(result).toEqual({
      stdout: '',
      stderr: `Resource already exists: ${projectPath}\n`,
      exitCode: 2,
    });
    expect(await readFile(sentinel, 'utf8')).toBe('keep');
  });

  test('selects the nearest ancestor Embedded Project before Git discovery', async () => {
    const home = join(temporaryDirectory, 'embedded-selection-home');
    const root = join(home, 'Research Notes');
    const nested = join(root, 'documents', 'sources');
    const projectPath = join(root, '.tickets');
    const ticketPath = join(projectPath, 'todo', '001-review-sources.md');
    await mkdir(nested, { recursive: true });
    await run(['bun', resolve(repositoryRoot, 'src/cli.ts'), 'init'], {
      cwd: root,
      env: { HOME: home },
    });

    expect(
      await run(
        [
          'bun',
          resolve(repositoryRoot, 'src/cli.ts'),
          'create',
          'Review Sources',
        ],
        { cwd: nested, env: { HOME: home } }
      )
    ).toEqual({ stdout: `${ticketPath}\n`, stderr: '', exitCode: 0 });
  });

  test('reads Embedded tickets from nested directories', async () => {
    const home = join(temporaryDirectory, 'embedded-read-home');
    const root = join(home, 'research');
    const nested = join(root, 'documents');
    const ticketPath = join(root, '.tickets', 'todo', '001-review-notes.md');
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await mkdir(nested, { recursive: true });
    await run([...cli, 'init'], { cwd: root, env: { HOME: home } });
    await run([...cli, 'create', 'Review Notes'], {
      cwd: root,
      env: { HOME: home },
    });
    const document = await readFile(ticketPath, 'utf8');

    expect(
      await run([...cli, 'show', '001-review-notes'], {
        cwd: nested,
        env: { HOME: home },
      })
    ).toEqual({
      stdout: `${ticketPath}\n${document}`,
      stderr: '',
      exitCode: 0,
    });
    expect(
      await run([...cli, 'list', 'todo'], {
        cwd: nested,
        env: { HOME: home },
      })
    ).toEqual({
      stdout: `todo\t001-review-notes\t${ticketPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(
      await run([...cli, 'search', '--unblocked'], {
        cwd: nested,
        env: { HOME: home },
      })
    ).toEqual({
      stdout: `todo\t001-review-notes\t${ticketPath}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('selects a nested Embedded Project instead of its ancestor', async () => {
    const home = join(temporaryDirectory, 'nested-embedded-home');
    const outer = join(home, 'research');
    const inner = join(outer, 'focused-study');
    const nested = join(inner, 'documents');
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await mkdir(nested, { recursive: true });
    await run([...cli, 'init'], { cwd: outer, env: { HOME: home } });
    await run([...cli, 'init'], { cwd: inner, env: { HOME: home } });

    const ticketPath = join(inner, '.tickets', 'todo', '001-inner-ticket.md');
    expect(
      await run([...cli, 'create', 'Inner Ticket'], {
        cwd: nested,
        env: { HOME: home },
      })
    ).toEqual({ stdout: `${ticketPath}\n`, stderr: '', exitCode: 0 });
    expect(await readdir(join(outer, '.tickets', 'todo'))).toEqual([]);
  });

  test('gives explicit Workspace selection precedence over an Embedded Project', async () => {
    const home = join(temporaryDirectory, 'embedded-override-home');
    const root = join(home, 'research');
    const workspace = join(home, 'workspace');
    const workspaceProject = join(workspace, 'platform');
    const workspaceTicket = join(
      workspaceProject,
      'todo',
      '001-workspace-ticket.md'
    );
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await mkdir(root, { recursive: true });
    await run([...cli, 'init'], { cwd: root, env: { HOME: home } });
    await run(
      [...cli, '--workspace', workspace, 'project', 'create', 'platform'],
      { cwd: root, env: { HOME: home } }
    );

    expect(
      await run(
        [
          ...cli,
          '--workspace',
          workspace,
          '--project',
          'platform',
          'create',
          'Workspace Ticket',
        ],
        { cwd: root, env: { HOME: home } }
      )
    ).toEqual({ stdout: `${workspaceTicket}\n`, stderr: '', exitCode: 0 });
    expect(await readdir(join(root, '.tickets', 'todo'))).toEqual([]);
    expect(
      await run([...cli, '--workspace', workspace, 'project', 'list'], {
        cwd: root,
        env: { HOME: home },
      })
    ).toEqual({
      stdout: `platform\t${workspaceProject}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('resolves qualified relationship IDs against same-name Workspace Projects', async () => {
    const home = join(temporaryDirectory, 'embedded-selector-collision-home');
    const root = join(home, 'research');
    const workspaceTicket = join(
      home,
      '.local',
      'state',
      'tickets',
      'research',
      'todo',
      '001-workspace-source.md'
    );
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await Promise.all([
      mkdir(root, { recursive: true }),
      mkdir(resolve(workspaceTicket, '..'), { recursive: true }),
    ]);
    await writeFile(workspaceTicket, '---\nBlocked-By: []\n---\n');
    await run([...cli, 'init'], { cwd: root, env: { HOME: home } });
    await run([...cli, 'create', 'Local Source'], {
      cwd: root,
      env: { HOME: home },
    });

    const dependent = await run(
      [
        ...cli,
        'create',
        'dependent',
        '--parent',
        'research/001',
        '--blocked-by',
        '001',
      ],
      { cwd: root, env: { HOME: home } }
    );
    const dependentPath = join(root, '.tickets', 'todo', '002-dependent.md');
    expect(dependent).toEqual({
      stdout: `${dependentPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await readFile(dependentPath, 'utf8')).toContain(
      'Parent: research/001-workspace-source\nBlocked-By:\n  - 001-local-source'
    );
    expect(
      await run(
        [...cli, 'search', '--parent', 'research/001', '--blocked-by', '001'],
        { cwd: root, env: { HOME: home } }
      )
    ).toEqual({
      stdout: `todo\t002-dependent\t${dependentPath}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('renames Embedded tickets and cleans only Embedded references', async () => {
    const home = join(temporaryDirectory, 'embedded-mutation-home');
    const root = join(home, 'research');
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await mkdir(root, { recursive: true });
    await run([...cli, 'init'], { cwd: root, env: { HOME: home } });
    await run([...cli, 'create', 'source'], {
      cwd: root,
      env: { HOME: home },
    });
    const dependentPath = join(root, '.tickets', 'todo', '002-dependent.md');
    await run([...cli, 'create', 'dependent', '--blocked-by', '001-source'], {
      cwd: root,
      env: { HOME: home },
    });

    const renamedPath = join(root, '.tickets', 'todo', '001-renamed-source.md');
    expect(
      await run([...cli, 'rename', '001-source', 'Renamed Source'], {
        cwd: root,
        env: { HOME: home },
      })
    ).toEqual({ stdout: `${renamedPath}\n`, stderr: '', exitCode: 0 });
    expect(await readFile(dependentPath, 'utf8')).toContain(
      'Blocked-By:\n  - 001-renamed-source'
    );
  });

  test('does not rewrite same-name qualified Workspace references during Embedded rename', async () => {
    const home = join(temporaryDirectory, 'embedded-collision-rename-home');
    const root = join(home, 'research');
    const workspaceTicket = join(
      home,
      '.local',
      'state',
      'tickets',
      'research',
      'todo',
      '001-shared-source.md'
    );
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await Promise.all([
      mkdir(root, { recursive: true }),
      mkdir(resolve(workspaceTicket, '..'), { recursive: true }),
    ]);
    await writeFile(workspaceTicket, '---\nTags: []\n---\n');
    await run([...cli, 'init'], { cwd: root, env: { HOME: home } });
    await run([...cli, 'create', 'Shared Source'], {
      cwd: root,
      env: { HOME: home },
    });
    const dependent = await run(
      [
        ...cli,
        'create',
        'dependent',
        '--blocked-by',
        'research/001-shared-source',
      ],
      { cwd: root, env: { HOME: home } }
    );

    await run([...cli, 'rename', '001-shared-source', 'Renamed Local'], {
      cwd: root,
      env: { HOME: home },
    });
    expect(await readFile(dependent.stdout.trim(), 'utf8')).toContain(
      'research/001-shared-source'
    );
  });

  test('does not remove same-name qualified Workspace blockers during Embedded completion', async () => {
    const home = join(temporaryDirectory, 'embedded-collision-complete-home');
    const root = join(home, 'research');
    const workspaceTicket = join(
      home,
      '.local',
      'state',
      'tickets',
      'research',
      'todo',
      '001-shared-source.md'
    );
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await Promise.all([
      mkdir(root, { recursive: true }),
      mkdir(resolve(workspaceTicket, '..'), { recursive: true }),
    ]);
    await writeFile(workspaceTicket, '---\nTags: []\n---\n');
    await run([...cli, 'init'], { cwd: root, env: { HOME: home } });
    await run([...cli, 'create', 'Shared Source'], {
      cwd: root,
      env: { HOME: home },
    });
    const dependent = await run(
      [
        ...cli,
        'create',
        'dependent',
        '--blocked-by',
        'research/001-shared-source',
      ],
      { cwd: root, env: { HOME: home } }
    );

    await run([...cli, 'done', '001-shared-source'], {
      cwd: root,
      env: { HOME: home },
    });
    expect(await readFile(dependent.stdout.trim(), 'utf8')).toContain(
      'research/001-shared-source'
    );
  });

  test('routes qualified mutations to the Workspace without cross-store cleanup', async () => {
    const home = join(temporaryDirectory, 'embedded-qualified-mutation-home');
    const root = join(home, 'research');
    const workspaceProject = join(
      home,
      '.local',
      'state',
      'tickets',
      'platform'
    );
    const workspaceTicket = join(
      workspaceProject,
      'todo',
      '001-workspace-design.md'
    );
    const completedPath = join(
      workspaceProject,
      'done',
      '001-workspace-design.md'
    );
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await Promise.all([
      mkdir(root, { recursive: true }),
      mkdir(resolve(workspaceTicket, '..'), { recursive: true }),
    ]);
    await writeFile(workspaceTicket, '---\nTags: []\n---\n');
    await run([...cli, 'init'], { cwd: root, env: { HOME: home } });
    const created = await run(
      [
        ...cli,
        'create',
        'dependent',
        '--blocked-by',
        'platform/001-workspace-design',
      ],
      { cwd: root, env: { HOME: home } }
    );

    expect(
      await run([...cli, 'done', 'platform/001-workspace-design'], {
        cwd: root,
        env: { HOME: home },
      })
    ).toEqual({ stdout: `${completedPath}\n`, stderr: '', exitCode: 0 });
    expect(await readFile(created.stdout.trim(), 'utf8')).toContain(
      'platform/001-workspace-design'
    );
  });

  test('lints Embedded references against Workspace Projects', async () => {
    const home = join(temporaryDirectory, 'embedded-lint-home');
    const root = join(home, 'research');
    const workspaceTicket = join(
      home,
      '.local',
      'state',
      'tickets',
      'platform',
      'todo',
      '001-workspace-design.md'
    );
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await Promise.all([
      mkdir(root, { recursive: true }),
      mkdir(resolve(workspaceTicket, '..'), { recursive: true }),
    ]);
    await writeFile(workspaceTicket, '---\nTags: []\n---\n');
    await run([...cli, 'init'], { cwd: root, env: { HOME: home } });
    await run(
      [
        ...cli,
        'create',
        'dependent',
        '--blocked-by',
        'platform/001-workspace-design',
      ],
      { cwd: root, env: { HOME: home } }
    );

    expect(
      await run([...cli, 'lint', '--json'], {
        cwd: root,
        env: { HOME: home },
      })
    ).toEqual({
      stdout: `${JSON.stringify({ project: 'research', violations: [] }, null, 2)}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('reports broken qualified references when the Workspace is absent', async () => {
    const home = join(temporaryDirectory, 'embedded-broken-reference-home');
    const root = join(home, 'research');
    const ticketPath = join(root, '.tickets', 'todo', '001-dependent.md');
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await mkdir(root, { recursive: true });
    await run([...cli, 'init'], { cwd: root, env: { HOME: home } });
    await run(
      [...cli, 'create', 'dependent', '--blocked-by', 'platform/001-missing'],
      { cwd: root, env: { HOME: home } }
    );

    expect(
      await run([...cli, 'lint'], { cwd: root, env: { HOME: home } })
    ).toEqual({
      stdout: `${ticketPath}\tbroken-blocker-reference\tBlocker reference does not resolve to exactly one ticket: platform/001-missing\n`,
      stderr: '',
      exitCode: 1,
    });
  });

  test('prepends the active Embedded Project to the default project list', async () => {
    const home = join(temporaryDirectory, 'embedded-project-list-home');
    const root = join(home, 'Research Project');
    const embeddedPath = join(root, '.tickets');
    const workspace = join(home, '.local', 'state', 'tickets');
    const alphaPath = join(workspace, 'alpha');
    const zuluPath = join(workspace, 'zulu');
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await Promise.all([
      mkdir(root, { recursive: true }),
      mkdir(alphaPath, { recursive: true }),
      mkdir(zuluPath, { recursive: true }),
    ]);
    await run([...cli, 'init'], { cwd: root, env: { HOME: home } });

    const expected = {
      stdout: `research-project\t${embeddedPath}\nalpha\t${alphaPath}\nzulu\t${zuluPath}\n`,
      stderr: '',
      exitCode: 0,
    };
    expect(
      await run([...cli, 'project', 'list'], {
        cwd: root,
        env: { HOME: home },
      })
    ).toEqual(expected);
    expect(
      await run([...cli, '--project', 'alpha', 'project', 'list'], {
        cwd: root,
        env: { HOME: home },
      })
    ).toEqual(expected);
  });

  test('lists only the active Embedded Project when the Workspace is absent', async () => {
    const home = join(temporaryDirectory, 'embedded-only-list-home');
    const root = join(home, 'research');
    const embeddedPath = join(root, '.tickets');
    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    await mkdir(root, { recursive: true });
    await run([...cli, 'init'], { cwd: root, env: { HOME: home } });

    expect(
      await run([...cli, 'project', 'list', '--json'], {
        cwd: root,
        env: { HOME: home },
      })
    ).toEqual({
      stdout: `${JSON.stringify(
        { projects: [{ name: 'research', path: embeddedPath }] },
        null,
        2
      )}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('fails on a nearest Embedded Project without project metadata', async () => {
    const home = join(temporaryDirectory, 'invalid-embedded-home');
    const root = join(home, 'research');
    const projectPath = join(root, '.tickets');
    await mkdir(projectPath, { recursive: true });

    const result = await run(
      ['bun', resolve(repositoryRoot, 'src/cli.ts'), 'project', 'list'],
      { cwd: root, env: { HOME: home } }
    );
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(join(projectPath, 'project.md'));
    expect(result.exitCode).toBe(2);
  });

  test('fails on invalid Embedded Project metadata', async () => {
    const home = join(temporaryDirectory, 'invalid-embedded-metadata-home');
    const root = join(home, 'research');
    const projectPath = join(root, '.tickets');
    await mkdir(join(projectPath, 'todo'), { recursive: true });
    await writeFile(join(projectPath, 'project.md'), '---\nGit-Repo:\n---\n');

    expect(
      await run(
        ['bun', resolve(repositoryRoot, 'src/cli.ts'), 'project', 'list'],
        { cwd: root, env: { HOME: home } }
      )
    ).toEqual({
      stdout: '',
      stderr: 'Project Default-Status must be a normalized status name\n',
      exitCode: 2,
    });
  });

  test('rejects an invalid Embedded Project repository association', async () => {
    const home = join(temporaryDirectory, 'invalid-embedded-repository-home');
    const root = join(home, 'research');
    const projectPath = join(root, '.tickets');
    await mkdir(join(projectPath, 'todo'), { recursive: true });
    await writeFile(
      join(projectPath, 'project.md'),
      '---\nDefault-Status: todo\nGit-Repo: 42\n---\n'
    );

    expect(
      await run(
        ['bun', resolve(repositoryRoot, 'src/cli.ts'), 'status', 'list'],
        { cwd: root, env: { HOME: home } }
      )
    ).toEqual({
      stdout: '',
      stderr: 'Git-Repo is not a supported remote\n',
      exitCode: 2,
    });
  });

  test('creates default and custom projects and reports only their paths', async () => {
    const workspace = join(temporaryDirectory, 'create-projects');
    const defaultPath = join(workspace, 'default-project');
    const customPath = join(workspace, 'custom-project');

    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts')];
    expect(
      await run(
        [
          ...cli,
          '--workspace',
          workspace,
          'project',
          'create',
          'default-project',
        ],
        { cwd: temporaryDirectory }
      )
    ).toEqual({ stdout: `${defaultPath}\n`, stderr: '', exitCode: 0 });
    expect(
      await run(
        [
          ...cli,
          '--workspace',
          workspace,
          'project',
          'create',
          'custom-project',
          '--default-status',
          'backlog',
        ],
        { cwd: temporaryDirectory }
      )
    ).toEqual({ stdout: `${customPath}\n`, stderr: '', exitCode: 0 });
    expect(await readFile(join(customPath, 'project.md'), 'utf8')).toBe(
      '---\nDefault-Status: backlog\nGit-Repo:\n---\n'
    );
  });

  test('handles unavailable and failed Git origin inspection during project creation', async () => {
    const workspace = join(temporaryDirectory, 'creation-origin-outcomes');
    for (const [name, inspection] of [
      ['missing-origin', { ok: false, reason: 'missing-origin' }],
      ['invalid-origin', { ok: false, reason: 'invalid-origin' }],
    ] as const) {
      const projectPath = join(workspace, name);
      expect(
        await captureProcessOutput(async () => {
          await createProgram({
            inspectGitOrigin: async () => inspection,
          }).parseAsync([
            'node',
            'tickets',
            '--workspace',
            workspace,
            'project',
            'create',
            name,
          ]);
        })
      ).toEqual({
        stdout: `${projectPath}\n`,
        stderr: '',
        exitCode: undefined,
      });
      expect(await readFile(join(projectPath, 'project.md'), 'utf8')).toBe(
        '---\nDefault-Status: todo\nGit-Repo:\n---\n'
      );
    }

    expect(
      await captureProcessOutput(async () => {
        await createProgram({
          inspectGitOrigin: async () => ({
            ok: false,
            reason: 'git-error',
            operation: 'read-origin',
            detail: 'permission denied',
          }),
        }).parseAsync([
          'node',
          'tickets',
          '--workspace',
          workspace,
          'project',
          'create',
          'git-failure',
        ]);
      })
    ).toEqual({
      stdout: '',
      stderr:
        'Cannot create a project: Git could not read its origin ("permission denied").\n',
      exitCode: 2,
    });
    expect((await readdir(workspace)).sort()).toEqual([
      'invalid-origin',
      'missing-origin',
    ]);
  });

  test('creates a status and fully populated ticket in an explicit project', async () => {
    const workspace = join(temporaryDirectory, 'create-resources');
    const projectPath = join(workspace, 'alpha-project');
    await run(
      [
        'bun',
        resolve(repositoryRoot, 'src/cli.ts'),
        '--workspace',
        workspace,
        'project',
        'create',
        'alpha-project',
      ],
      { cwd: temporaryDirectory }
    );

    const statusPath = join(projectPath, 'review');
    expect(
      await run([
        'bun',
        'src/cli.ts',
        '--workspace',
        workspace,
        '--project',
        'alpha-project',
        'status',
        'create',
        'review',
      ])
    ).toEqual({ stdout: `${statusPath}\n`, stderr: '', exitCode: 0 });

    const ticketPath = join(statusPath, '001-add-resource.md');
    expect(
      await run([
        'bun',
        'src/cli.ts',
        '--workspace',
        workspace,
        '--project',
        'alpha-project',
        'create',
        'add-resource',
        '--status',
        'review',
        '--assign',
        'agent-one',
        '--tag',
        'feature',
        'cli',
        '--parent',
        'other-project/001-parent',
        '--blocked-by',
        '002-blocker',
        'other-project/003-blocker',
      ])
    ).toEqual({ stdout: `${ticketPath}\n`, stderr: '', exitCode: 0 });
    expect(await readFile(ticketPath, 'utf8')).toBe(
      [
        '---',
        'Assigned-To: agent-one',
        'Tags:',
        '  - feature',
        '  - cli',
        'Parent: other-project/001-parent',
        'Blocked-By:',
        '  - 002-blocker',
        '  - other-project/003-blocker',
        '---',
        '',
      ].join('\n')
    );
  });

  test('associates a new project with Git for later discovery', async () => {
    const workspace = join(temporaryDirectory, 'discovered-creation');
    const projectPath = join(workspace, 'discovered-project');
    const repository = join(temporaryDirectory, 'creation-repository');
    await mkdir(repository);
    expect(await run(['git', 'init'], { cwd: repository })).toMatchObject({
      exitCode: 0,
    });
    expect(
      await run(
        ['git', 'remote', 'add', 'origin', 'git@example.com:owner/repo.git'],
        { cwd: repository }
      )
    ).toMatchObject({ exitCode: 0 });

    const cli = ['bun', resolve(repositoryRoot, 'src/cli.ts'), '--workspace'];
    expect(
      await run(
        [...cli, workspace, 'project', 'create', 'discovered-project'],
        { cwd: repository }
      )
    ).toEqual({ stdout: `${projectPath}\n`, stderr: '', exitCode: 0 });
    expect(await readFile(join(projectPath, 'project.md'), 'utf8')).toBe(
      '---\nDefault-Status: todo\nGit-Repo: git@example.com:owner/repo.git\n---\n'
    );
    expect(
      await run([...cli, workspace, 'status', 'create', 'review'], {
        cwd: repository,
      })
    ).toEqual({
      stdout: `${join(projectPath, 'review')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(
      await run([...cli, workspace, 'create', 'discovered-ticket'], {
        cwd: repository,
      })
    ).toEqual({
      stdout: `${join(projectPath, 'todo', '001-discovered-ticket.md')}\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  test('creation failures emit no stdout and exit 2 without overwriting', async () => {
    const workspace = join(temporaryDirectory, 'create-failures');
    const command = [
      'bun',
      'src/cli.ts',
      '--workspace',
      workspace,
      'project',
      'create',
      'alpha-project',
    ];
    expect((await run(command)).exitCode).toBe(0);
    const original = await readFile(
      join(workspace, 'alpha-project', 'project.md'),
      'utf8'
    );

    expect(await run(command)).toEqual({
      stdout: '',
      stderr: `Resource already exists: ${join(workspace, 'alpha-project')}\n`,
      exitCode: 2,
    });
    expect(
      await readFile(join(workspace, 'alpha-project', 'project.md'), 'utf8')
    ).toBe(original);

    expect(
      await run(
        [
          'bun',
          resolve(repositoryRoot, 'src/cli.ts'),
          '--workspace',
          workspace,
          'create',
          'missing-selection',
        ],
        { cwd: temporaryDirectory }
      )
    ).toEqual({
      stdout: '',
      stderr:
        'Cannot discover a project: the current directory is not in a Git worktree; use --project.\n',
      exitCode: 2,
    });

    expect(
      await run([
        'bun',
        'src/cli.ts',
        '--workspace',
        workspace,
        '--project',
        'alpha-project',
        'create',
        'bad-status',
        '--status',
        'missing',
      ])
    ).toEqual({
      stdout: '',
      stderr: 'Status not found: missing\n',
      exitCode: 2,
    });
  });
});

describe.each([
  ['Bun entry point', () => ['bun', 'tests/fixtures/interactive-cli.ts']],
  ['native executable', () => [interactiveExecutablePath]],
])('%s interactive prompt', (_name, getCommand) => {
  test('a decline preserves the skill and exits successfully', async () => {
    const target = join(temporaryDirectory, `${_name}-decline`, 'tickets');
    const installedPath = join(target, 'SKILL.md');
    await mkdir(target, { recursive: true });
    await writeFile(installedPath, 'keep me');

    expect(
      await run([...getCommand(), 'skill', 'install', '--target', target], {
        stdin: '\n',
      })
    ).toEqual({
      stdout: '',
      stderr: `${installedPath} already exists. Overwrite? [y/N] `,
      exitCode: 0,
    });
    expect(await readFile(installedPath, 'utf8')).toBe('keep me');
  });

  test('a confirmation replaces the skill', async () => {
    const target = join(temporaryDirectory, `${_name}-confirm`, 'tickets');
    const installedPath = join(target, 'SKILL.md');
    await mkdir(target, { recursive: true });
    await writeFile(installedPath, 'old skill');

    expect(
      await run([...getCommand(), 'skill', 'install', '--target', target], {
        stdin: 'yes\n',
      })
    ).toEqual({
      stdout: `${installedPath}\n`,
      stderr: `${installedPath} already exists. Overwrite? [y/N] `,
      exitCode: 0,
    });
    expect(await readFile(installedPath)).toEqual(await readFile(assetPath));
  });
});

describe.each([
  ['Bun entry point', () => ['bun', 'src/cli.ts']],
  ['native executable', () => [executablePath]],
])('%s overwrite behavior', (_name, getCommand) => {
  test('fails without output when a non-interactive overwrite needs --force', async () => {
    const target = join(
      temporaryDirectory,
      `${_name}-non-interactive`,
      'tickets'
    );
    const installedPath = join(target, 'SKILL.md');
    await mkdir(target, { recursive: true });
    await writeFile(installedPath, 'keep me');

    expect(
      await run([...getCommand(), 'skill', 'install', '--target', target])
    ).toEqual({
      stdout: '',
      stderr: `${installedPath} already exists; use --force to overwrite it\n`,
      exitCode: 2,
    });
    expect(await readFile(installedPath, 'utf8')).toBe('keep me');
  });

  test('--force preserves unrelated target files', async () => {
    const target = join(temporaryDirectory, `${_name}-force`, 'tickets');
    const installedPath = join(target, 'SKILL.md');
    const unrelatedPath = join(target, 'notes.txt');
    await mkdir(target, { recursive: true });
    await writeFile(installedPath, 'old skill');
    await writeFile(unrelatedPath, 'keep me');

    expect(
      await run([
        ...getCommand(),
        'skill',
        'install',
        '--target',
        target,
        '--force',
      ])
    ).toEqual({
      stdout: `${installedPath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await readFile(installedPath)).toEqual(await readFile(assetPath));
    expect(await readFile(unrelatedPath, 'utf8')).toBe('keep me');
  });
});

describe('ticket mutation commands', () => {
  test('renames cross-workspace references and shares idempotent completion between done and move', async () => {
    const workspace = join(temporaryDirectory, 'mutation-cli-workspace');
    const alphaTodo = join(workspace, 'alpha-project', 'todo');
    const betaTodo = join(workspace, 'beta-project', 'todo');
    await Promise.all([
      mkdir(alphaTodo, { recursive: true }),
      mkdir(betaTodo, { recursive: true }),
    ]);
    await writeFile(
      join(alphaTodo, '001-original.md'),
      '---\nAssigned-To: pi\nBlocked-By: [999-recorded]\n---\nTarget\r\n'
    );
    await writeFile(
      join(betaTodo, '001-dependent.md'),
      '---\nParent: alpha-project/001-original\nBlocked-By: [alpha-project/001-original]\n---\n'
    );
    const base = ['bun', 'src/cli.ts', '--workspace', workspace];
    const renamedPath = join(alphaTodo, '001-renamed.md');

    expect(
      await run([
        ...base,
        '--project',
        'alpha-project',
        'rename',
        '001-original',
        'renamed',
      ])
    ).toEqual({ stdout: `${renamedPath}\n`, stderr: '', exitCode: 0 });
    expect(await readFile(join(betaTodo, '001-dependent.md'), 'utf8')).toBe(
      '---\nParent: alpha-project/001-renamed\nBlocked-By:\n  - alpha-project/001-renamed\n---\n'
    );

    const donePath = join(workspace, 'alpha-project', 'done', '001-renamed.md');
    expect(await run([...base, 'done', 'alpha-project/001-renamed'])).toEqual({
      stdout: `${donePath}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await readFile(donePath, 'utf8')).toBe(
      '---\nAssigned-To: pi\nBlocked-By: [999-recorded]\n---\nTarget\r\n'
    );
    expect(await readFile(join(betaTodo, '001-dependent.md'), 'utf8')).toBe(
      '---\nParent: alpha-project/001-renamed\nBlocked-By: []\n---\n'
    );

    await writeFile(
      join(betaTodo, '002-late.md'),
      '---\nBlocked-By: [alpha-project/001-renamed]\n---\n'
    );
    expect(
      await run([...base, 'move', 'alpha-project/001-renamed', 'done'])
    ).toEqual({ stdout: `${donePath}\n`, stderr: '', exitCode: 0 });
    expect(await readFile(join(betaTodo, '002-late.md'), 'utf8')).toBe(
      '---\nBlocked-By: []\n---\n'
    );

    expect(
      await run([...base, 'move', 'alpha-project/001-renamed', 'todo'])
    ).toEqual({
      stdout: `${join(alphaTodo, '001-renamed.md')}\n`,
      stderr: '',
      exitCode: 0,
    });
    expect(await readFile(join(betaTodo, '002-late.md'), 'utf8')).toBe(
      '---\nBlocked-By: []\n---\n'
    );
  });

  test('reports sorted cleanup failures with no stdout and keeps successful changes', async () => {
    const workspace = join(temporaryDirectory, 'mutation-cli-partial');
    const todo = join(workspace, 'alpha-project', 'todo');
    await mkdir(todo, { recursive: true });
    await writeFile(join(todo, '001-old.md'), '---\nBlocked-By: []\n---\n');
    await writeFile(
      join(todo, '002-updated.md'),
      '---\nParent: 001-old\nBlocked-By: []\n---\n'
    );
    const malformed = join(todo, '003-malformed.md');
    await writeFile(malformed, 'malformed\n');

    expect(
      await run([
        'bun',
        'src/cli.ts',
        '--workspace',
        workspace,
        '--project',
        'alpha-project',
        'rename',
        '001-old',
        'new-name',
      ])
    ).toEqual({
      stdout: '',
      stderr: `${malformed}\tYAML front matter is missing or not delimited correctly\n`,
      exitCode: 2,
    });
    expect(await Bun.file(join(todo, '001-new-name.md')).exists()).toBe(true);
    expect(await readFile(join(todo, '002-updated.md'), 'utf8')).toBe(
      '---\nParent: 001-new-name\nBlocked-By: []\n---\n'
    );
  });

  test('reports completion cleanup failures after preserving visible partial changes', async () => {
    const workspace = join(temporaryDirectory, 'completion-cli-partial');
    const todo = join(workspace, 'alpha-project', 'todo');
    await mkdir(todo, { recursive: true });
    const source = '---\nAssigned-To: pi\nBlocked-By: []\n---\nExact\r\n';
    await writeFile(join(todo, '001-finish.md'), source);
    await writeFile(
      join(todo, '002-dependent.md'),
      '---\nBlocked-By: [001-finish]\n---\n'
    );
    const malformed = join(todo, '003-malformed.md');
    await writeFile(malformed, 'malformed\n');

    expect(
      await run([
        'bun',
        'src/cli.ts',
        '--workspace',
        workspace,
        '--project',
        'alpha-project',
        'done',
        '001-finish',
      ])
    ).toEqual({
      stdout: '',
      stderr: `${malformed}\tYAML front matter is missing or not delimited correctly\n`,
      exitCode: 2,
    });
    expect(
      await readFile(
        join(workspace, 'alpha-project', 'done', '001-finish.md'),
        'utf8'
      )
    ).toBe(source);
    expect(await readFile(join(todo, '002-dependent.md'), 'utf8')).toBe(
      '---\nBlocked-By: []\n---\n'
    );
  });

  test('rejects invalid mutation arguments with deterministic CLI failures', async () => {
    expect(await run(['bun', 'src/cli.ts', 'done', 'BAD'])).toEqual({
      stdout: '',
      stderr: 'Invalid ticket selector: BAD\n',
      exitCode: 2,
    });
  });
});

test('notify mode preserves JSON and raw stdout contracts', async () => {
  const workspace = join(temporaryDirectory, 'notify-output-workspace');
  const projectPath = join(workspace, 'alpha-project');
  const ticketPath = join(projectPath, 'todo/001-original.md');
  await mkdir(join(projectPath, 'todo'), { recursive: true });
  await writeFile(
    join(projectPath, 'project.md'),
    '---\nDefault-Status: todo\n---\n'
  );
  await writeFile(ticketPath, ticketSource);

  for (const [arguments_, stdout] of [
    [
      ['--workspace', workspace, 'project', 'list', '--json'],
      `${JSON.stringify(
        {
          projects: [{ name: 'alpha-project', path: projectPath }],
        },
        null,
        2
      )}\n`,
    ],
    [
      [
        '--workspace',
        workspace,
        '--project',
        'alpha-project',
        'show',
        '001-original',
      ],
      `${ticketPath}\n${ticketSource}`,
    ],
  ] as const) {
    expect(
      await captureProcessOutput(async () => {
        await createProgram({
          updateMessage: 'Update available: v1.2.3',
        }).parseAsync(['node', 'tickets', ...arguments_]);
      })
    ).toEqual({
      stdout,
      stderr: 'Update available: v1.2.3\n',
      exitCode: undefined,
    });
  }
});

test('successful manual update suppresses a pending notification', async () => {
  const update = {
    fetchLatestVersion: async () => ({
      success: true as const,
      data: { version: '1.2.3', downloadUrl: 'unused' },
    }),
    isNewerVersion,
    downloadBinary: async () => ({ success: true as const, data: 'unused' }),
    replaceBinary: async () => ({ success: true as const, data: undefined }),
  } satisfies UpdateDependencies;

  expect(
    await captureProcessOutput(async () => {
      await createProgram({
        currentVersion: '1.2.3',
        executablePath: '/tmp/tickets',
        update,
        updateMessage: 'Update available: v1.2.3',
      }).parseAsync(['node', 'tickets', 'update']);
    })
  ).toEqual({
    stdout:
      'Current version: 1.2.3\nChecking for updates...\nAlready on latest version (v1.2.3)\n',
    stderr: '',
    exitCode: undefined,
  });
});

test('update uses the standard output and failure status boundary', async () => {
  const update = {
    fetchLatestVersion: async () => ({
      success: false,
      error: 'No releases found',
    }),
    isNewerVersion,
    downloadBinary: async () => ({ success: true, data: 'unused' }),
    replaceBinary: async () => ({ success: true, data: undefined }),
  } satisfies UpdateDependencies;

  expect(
    await captureProcessOutput(async () => {
      await createProgram({
        currentVersion: '1.2.3',
        executablePath: '/tmp/tickets',
        update,
      }).parseAsync(['node', 'tickets', 'update']);
    })
  ).toEqual({
    stdout: 'Current version: 1.2.3\nChecking for updates...\n',
    stderr: 'Error checking for updates: No releases found\n',
    exitCode: 2,
  });
  process.exitCode = 0;
});
