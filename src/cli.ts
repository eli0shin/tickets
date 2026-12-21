#!/usr/bin/env bun
import { Command, type CommandUnknownOpts } from '@commander-js/extra-typings';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  getConfigPath,
  getUpdateBehavior,
  getUpdateCheckInterval,
  readConfig,
} from './config.ts';
import { handleAutoUpdate } from './auto-update.ts';
import { discoverEmbeddedProject } from './embedded.ts';
import { basename, join, resolve } from 'node:path';
import { version } from '../package.json';
import {
  createProject,
  createStatus,
  createTicket,
} from './commands/create.ts';
import { lintProject } from './commands/lint.ts';
import { completeTicket, moveTicket, renameTicket } from './commands/mutate.ts';
import {
  listProjects,
  listStatuses,
  listTickets,
  searchTickets,
  showTicket,
  validateProject,
  validateReference,
  validateSearchInput,
  validateStatus,
  type SearchInput,
} from './commands/read.ts';
import { installSkill } from './commands/skill.ts';
import { updateCommand, type UpdateDependencies } from './commands/update.ts';
import {
  inspectGitOrigin,
  selectProject,
  type GitOriginInspection,
  type ProjectRepository,
  type ProjectSelection,
  type SelectProjectOptions,
} from './git.ts';
import {
  assignUsageExitCode,
  confirmOverwrite,
  writeCommandFailure,
  writeCommandOutcome,
  writeLintOutcome,
  writeMutation,
  writeProjectList,
  writeShownTicket,
  writeSkillInstallation,
  writeStatusList,
  writeStderr,
  writeStdout,
  writeTicketMutation,
  writeTicketQueryResult,
  writeUnexpectedFailure,
  writeUpdateMessage,
  writeUpdateOutcome,
  writeWorkspaceSyncWarning,
} from './output.ts';
import {
  createEmbeddedProject,
  createEmbeddedTracker,
  createTracker,
  isNormalizedName,
  isTicketSelector,
  normalizeName,
  type DocumentDiagnostic,
  type Project,
  type Tracker,
} from './tracker/index.ts';
import type { ConfirmOverwrite } from './skill.ts';
import type { CommandOutcome, UpdateBehavior } from './types.ts';
import { getTicketsExecutablePath } from './update.ts';
import { runUpdaterWorker } from './updater-worker.ts';
import { startUiServer } from './ui/index.ts';
import { openBrowser } from './ui/browser.ts';
import { createWorkspaceSync } from './workspace-sync.ts';

type GlobalOptions = {
  readonly workspace?: string;
  readonly project?: string;
};

type RootCommand = Command<[], GlobalOptions, Record<string, never>>;

type ProjectRepositoriesOutcome =
  | { readonly ok: true; readonly value: readonly ProjectRepository[] }
  | { readonly ok: false; readonly diagnostic: DocumentDiagnostic };

const commanderExitMarker = Symbol('expected Commander exit');

type ExpectedCommanderExit = {
  readonly [commanderExitMarker]: true;
  readonly exitCode: number;
};

type SelectProjectForCli = (
  options: SelectProjectOptions
) => Promise<ProjectSelection>;

type InspectGitOriginForCli = (cwd: string) => Promise<GitOriginInspection>;

type CliDependencies = {
  confirmOverwrite?: ConfirmOverwrite;
  selectProject?: SelectProjectForCli;
  inspectGitOrigin?: InspectGitOriginForCli;
  update?: UpdateDependencies;
  interactive?: boolean;
  cwd?: string;
  executablePath?: string;
  currentVersion?: string;
  updateMessage?: string;
};

type SelectionContext = {
  readonly program: RootCommand;
  readonly cwd: string;
  readonly select: SelectProjectForCli;
  /** Resolve the Workspace root, syncing it first when it is Git-backed. */
  readonly openWorkspace: (workspace: string | undefined) => Promise<string>;
};

type SearchOptions = SearchInput & { readonly json?: boolean };
type EmbeddedMetadataValidation = 'all' | 'non-default' | 'none';

export function createProgram({
  confirmOverwrite: confirm = confirmOverwrite,
  selectProject: select = selectProjectForCli,
  inspectGitOrigin: inspectOrigin = inspectGitOrigin,
  update,
  interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY),
  cwd = process.cwd(),
  executablePath = getTicketsExecutablePath(),
  currentVersion = version,
  updateMessage,
}: CliDependencies = {}): RootCommand {
  let pendingUpdateMessage = updateMessage;
  const program = new Command()
    .configureOutput({ writeOut: writeStdout, writeErr: writeStderr })
    .exitOverride((error) => commanderExit(error.exitCode))
    .showSuggestionAfterError(false)
    .name('tickets')
    .description('Manage tickets in a local filesystem tracker')
    .version(version)
    .option(
      '--workspace <path>',
      'override the default ~/.local/state/tickets workspace'
    )
    .option('--project <name>', 'select a project by name');
  const workspaceSync = createWorkspaceSync();
  const openWorkspace = async (workspace: string | undefined) => {
    const root = workspaceRootFor(workspace);
    writeWorkspaceSyncWarning(await workspaceSync.begin(root));
    return root;
  };
  const context = {
    program,
    cwd,
    select,
    openWorkspace,
  } satisfies SelectionContext;

  program
    .command('init')
    .description('initialize an Embedded Project in the current directory')
    .option('--default-status <status>', 'default status (replaces todo)')
    .action(async ({ defaultStatus }) => {
      const parentDirectory = resolve(cwd);
      const name = normalizeName(basename(parentDirectory));
      if (name === null) {
        return writeCommandFailure({
          kind: 'message',
          message: `Cannot derive a project name from directory: ${parentDirectory}`,
        });
      }
      writeMutation(
        await createEmbeddedProject(
          parentDirectory,
          name,
          defaultStatus ?? 'todo'
        )
      );
    });

  const project = program.command('project').description('manage projects');
  project
    .command('list')
    .description('list projects')
    .option('--json', 'emit JSON output')
    .action(async ({ json }) => {
      const globals = program.opts();
      let embeddedProject: Project | undefined;
      if (globals.workspace === undefined) {
        const embedded = await discoverEmbeddedProject(cwd);
        if (!embedded.ok) {
          return writeCommandFailure({
            kind: 'diagnostic',
            diagnostic: embedded.diagnostic,
          });
        }
        embeddedProject = embedded.project;
        if (embeddedProject !== undefined) {
          const validation = await validateEmbeddedProject(
            embeddedProject,
            workspaceRootFor(undefined)
          );
          if (!validation.ok) return writeCommandFailure(validation.failure);
        }
      }

      const workspaceRoot = await openWorkspace(globals.workspace);
      if (
        embeddedProject !== undefined &&
        (await pathIsMissing(workspaceRoot))
      ) {
        return writeProjectList([embeddedProject], Boolean(json));
      }

      const projects = await listProjects(createTracker(workspaceRoot));
      if (!projects.ok) return writeCommandFailure(projects.failure);
      writeProjectList(
        embeddedProject === undefined
          ? projects.value
          : [embeddedProject, ...projects.value],
        Boolean(json)
      );
    });
  project
    .command('create')
    .description('create a project')
    .argument('<name>', 'normalized project name')
    .option('--default-status <status>', 'default status (replaces todo)')
    .action(async (name, { defaultStatus }) => {
      const inspection = await inspectOrigin(cwd);
      if (!inspection.ok && inspection.reason === 'git-error') {
        return writeCommandFailure({
          kind: 'message',
          message: `Cannot create a project: Git could not ${inspection.operation === 'inspect-worktree' ? 'inspect the current worktree' : 'read its origin'} (${JSON.stringify(inspection.detail)}).`,
        });
      }
      writeMutation(
        await createProject(
          createTracker(await openWorkspace(program.opts().workspace)),
          name,
          defaultStatus,
          inspection.ok ? inspection.origin : undefined
        )
      );
    });

  const status = program.command('status').description('manage statuses');
  status
    .command('list')
    .description('list statuses')
    .option('--json', 'emit JSON output')
    .action(async ({ json }) => {
      const selected = await selectedTracker(context, true);
      if (!selected.ok) return writeCommandFailure(selected.failure);
      writeCommandOutcome(
        await listStatuses(selected.value.tracker, selected.value.project),
        (statuses) => {
          writeStatusList(selected.value.project, statuses, Boolean(json));
        }
      );
    });
  status
    .command('create')
    .description('create a status in the selected project')
    .argument('<name>', 'normalized status name')
    .action(async (name) => {
      const selected = await selectedTracker(context);
      if (!selected.ok) return writeCommandFailure(selected.failure);
      writeMutation(
        await createStatus(selected.value.tracker, selected.value.project, name)
      );
    });

  program
    .command('show')
    .description('show a ticket path and complete document')
    .argument('<selector>', 'ticket reference or literal ticket ID')
    .action(async (reference) => {
      const validation = validateReference(reference);
      if (!validation.ok) return writeCommandFailure(validation.failure);
      const separator = reference.indexOf('/');
      const selected =
        separator === -1
          ? await selectedTracker(context, true)
          : successfulSelection(
              createTracker(await openWorkspace(program.opts().workspace)),
              reference.slice(0, separator)
            );
      if (!selected.ok) return writeCommandFailure(selected.failure);
      writeCommandOutcome(
        await showTicket(
          selected.value.tracker,
          selected.value.project,
          reference
        ),
        writeShownTicket
      );
    });

  program
    .command('list')
    .description('list tickets in one status (defaults to Default-Status)')
    .argument('[status]')
    .option('--json', 'emit JSON output')
    .action(async (statusName, { json }) => {
      if (statusName !== undefined) {
        const validation = validateStatus(statusName);
        if (!validation.ok) return writeCommandFailure(validation.failure);
      }
      const selected = await selectedTracker(context, true, 'non-default');
      if (!selected.ok) return writeCommandFailure(selected.failure);
      writeCommandOutcome(
        await listTickets(
          selected.value.tracker,
          selected.value.project,
          statusName
        ),
        (result) => {
          writeTicketQueryResult(result, Boolean(json));
        }
      );
    });

  program
    .command('search')
    .description('search tickets using structured criteria')
    .option(
      '--status <status>',
      'match tickets in this status (repeatable)',
      collect,
      []
    )
    .option('--tag <tag>', 'match every tag', collect, [])
    .option(
      '--assigned-to <name>',
      'exactly match every assignee name',
      collect,
      []
    )
    .option('--unassigned', 'match unassigned tickets')
    .option('--parent <selector>', 'match every parent selector', collect, [])
    .option(
      '--blocked-by <selector>',
      'match non-completed tickets with every blocker selector',
      collect,
      []
    )
    .option('--unblocked', 'match non-completed tickets without blockers')
    .option('--json', 'emit JSON output')
    .action(async (options: SearchOptions) => {
      const validation = validateSearchInput(options);
      if (!validation.ok) return writeCommandFailure(validation.failure);
      const selected = await selectedTracker(context, true);
      if (!selected.ok) return writeCommandFailure(selected.failure);
      writeCommandOutcome(
        await searchTickets(
          selected.value.tracker,
          selected.value.project,
          options
        ),
        (result) => {
          writeTicketQueryResult(result, Boolean(options.json));
        }
      );
    });

  program
    .command('create')
    .description('create a ticket in the selected project')
    .argument(
      '<description>',
      'human-readable text; normalized to lowercase kebab-case'
    )
    .option('--status <status>', 'status for the new ticket')
    .option('--assign <name>', 'exact assignee name for the new ticket')
    .option('--tag <tag...>', 'one or more tags')
    .option('--parent <selector>', 'parent ticket reference or ID')
    .option('--blocked-by <selector...>', 'blocking ticket references or IDs')
    .action(async (description, options) => {
      const selected = await selectedTracker(context);
      if (!selected.ok) return writeCommandFailure(selected.failure);
      writeMutation(
        await createTicket(selected.value.tracker, selected.value.project, {
          description,
          status: options.status,
          assignee: options.assign,
          tags: options.tag,
          parent: options.parent,
          blockedBy: options.blockedBy,
        })
      );
    });

  program
    .command('rename')
    .description('rename a ticket and update workspace references')
    .argument('<selector>', 'ticket reference or literal ticket ID')
    .argument(
      '<description>',
      'human-readable text; normalized to lowercase kebab-case'
    )
    .action(async (reference, description) => {
      if (!validMutationReference(reference)) return;
      const selected = await mutationTracker(context, reference);
      if (!selected.ok) return writeCommandFailure(selected.failure);
      writeTicketMutation(
        await renameTicket(
          selected.value.tracker,
          selected.value.project,
          reference,
          description
        )
      );
    });

  program
    .command('move')
    .description('move a ticket to another status')
    .argument('<selector>', 'ticket reference or literal ticket ID')
    .argument('<status>', 'destination status')
    .action(async (reference, statusName) => {
      if (!validMutationReference(reference)) return;
      if (!isNormalizedName(statusName)) {
        return writeCommandFailure({
          kind: 'message',
          message: `Invalid status name: ${statusName}`,
        });
      }
      const selected = await mutationTracker(context, reference);
      if (!selected.ok) return writeCommandFailure(selected.failure);
      writeTicketMutation(
        await moveTicket(
          selected.value.tracker,
          selected.value.project,
          reference,
          statusName
        )
      );
    });

  program
    .command('done')
    .description('complete a ticket')
    .argument('<selector>', 'ticket reference or literal ticket ID')
    .action(async (reference) => {
      if (!validMutationReference(reference)) return;
      const selected = await mutationTracker(context, reference);
      if (!selected.ok) return writeCommandFailure(selected.failure);
      writeTicketMutation(
        await completeTicket(
          selected.value.tracker,
          selected.value.project,
          reference
        )
      );
    });

  program
    .command('ui')
    .description('open the local ticket board in your browser')
    .option(
      '--port <port>',
      'localhost port (0 chooses an available port)',
      '0'
    )
    .option('--no-open', 'start the server without opening a browser')
    .action(async ({ port, open }) => {
      if (!/^\d+$/.test(port) || Number(port) > 65535) {
        return writeCommandFailure({
          kind: 'message',
          message: 'Port must be an integer between 0 and 65535',
        });
      }
      const globals = program.opts();
      const result = await startUiServer({
        workspaceRoot: await openWorkspace(globals.workspace),
        cwd,
        includeEmbedded:
          globals.workspace === undefined && globals.project === undefined,
        project: globals.project,
        port: Number(port),
      });
      if (!result.ok)
        return writeCommandFailure({
          kind: 'diagnostic',
          diagnostic: result.diagnostic,
        });
      const server = result.value;
      const stop = () => {
        server.stop(true);
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      const url = server.url.href;
      writeStdout(`${url}\n`);
      if (open)
        void openBrowser(url).catch(() => {
          writeStderr(`Could not open a browser. Open ${url} manually.\n`);
        });
    });

  program
    .command('update')
    .description('update Tickets CLI to latest version')
    .action(async () => {
      const result = await updateCommand(
        currentVersion,
        executablePath,
        update
      );
      writeUpdateOutcome(result);
      if (result.outcome.ok) pendingUpdateMessage = undefined;
    });

  const skill = program.command('skill').description('manage agent skills');
  skill
    .command('install')
    .description('install the bundled Tickets skill')
    .option('--target <path>', 'exact skill directory to install into')
    .option('--force', 'overwrite an existing SKILL.md without prompting')
    .action(async ({ target, force }) => {
      writeSkillInstallation(
        await installSkill(
          { target, force },
          { interactive, confirmOverwrite: confirm }
        )
      );
    });

  program
    .command('lint')
    .description('validate the selected project')
    .option('--json', 'emit JSON output')
    .action(async ({ json }) => {
      const selected = await selectedTracker(context, false, 'none');
      if (!selected.ok) return writeCommandFailure(selected.failure);
      writeLintOutcome(
        selected.value.project,
        await lintProject(selected.value.tracker, selected.value.project),
        Boolean(json)
      );
    });

  program.hook('postAction', async (_program, actionCommand) => {
    writeWorkspaceSyncWarning(
      await workspaceSync.finish(syncCommitMessage(actionCommand))
    );
    writeUpdateMessage(pendingUpdateMessage);
  });

  return program;
}

type UpdateConfig = {
  readonly behavior: UpdateBehavior;
  readonly checkIntervalHours: number;
};

export async function getUpdateConfigFromFile(): Promise<UpdateConfig> {
  const result = await readConfig(getConfigPath());
  if (!result.success) {
    return { behavior: 'auto', checkIntervalHours: 24 };
  }
  return {
    behavior: getUpdateBehavior(result.data),
    checkIntervalHours: getUpdateCheckInterval(result.data),
  };
}

/** Compose CLI options and tracker-provided metadata with Git discovery. */
export async function selectProjectForCli(
  options: SelectProjectOptions
): Promise<ProjectSelection> {
  return await selectProject(options);
}

async function selectedTracker(
  { program, cwd, select, openWorkspace }: SelectionContext,
  validateExplicit = false,
  embeddedMetadataValidation: EmbeddedMetadataValidation = 'all'
): Promise<
  CommandOutcome<{ readonly tracker: Tracker; readonly project: string }>
> {
  const globals = program.opts();
  if (validateExplicit) {
    const validation = validateProject(globals.project);
    if (!validation.ok) return validation;
  }

  if (globals.workspace === undefined && globals.project === undefined) {
    const embedded = await discoverEmbeddedProject(cwd);
    if (!embedded.ok) {
      return {
        ok: false,
        failure: { kind: 'diagnostic', diagnostic: embedded.diagnostic },
      };
    }
    if (embedded.project !== undefined) {
      const referenceWorkspaceRoot = workspaceRootFor(undefined);
      if (embeddedMetadataValidation !== 'none') {
        const validation = await validateEmbeddedProject(
          embedded.project,
          referenceWorkspaceRoot,
          embeddedMetadataValidation === 'all'
        );
        if (!validation.ok) return validation;
        return successfulSelection(validation.value, embedded.project.name);
      }
      return successfulSelection(
        createEmbeddedTracker(embedded.project, referenceWorkspaceRoot),
        embedded.project.name
      );
    }
  }

  const tracker = createTracker(await openWorkspace(globals.workspace));
  const selected = await selectedProject(tracker, cwd, globals.project, select);
  return selected.ok ? successfulSelection(tracker, selected.value) : selected;
}

async function selectedProject(
  tracker: Tracker,
  cwd: string,
  explicitProject: string | undefined,
  select: SelectProjectForCli
): Promise<CommandOutcome<string>> {
  let repositoryFailure: DocumentDiagnostic | undefined;
  const selection = await select({
    cwd,
    explicitProject,
    loadProjects: async () => {
      const repositories = await loadProjectRepositories(tracker);
      if (repositories.ok) return repositories.value;
      repositoryFailure = repositories.diagnostic;
      return [];
    },
  });
  if (repositoryFailure !== undefined) {
    return {
      ok: false,
      failure: { kind: 'diagnostic', diagnostic: repositoryFailure },
    };
  }
  return selection.ok
    ? { ok: true, value: selection.project }
    : {
        ok: false,
        failure: { kind: 'project-selection', failure: selection },
      };
}

async function loadProjectRepositories(
  tracker: Tracker
): Promise<ProjectRepositoriesOutcome> {
  const projects = await tracker.discoverProjects();
  const discoveryFailure = projects.diagnostics.at(0);
  if (discoveryFailure !== undefined) {
    return { ok: false, diagnostic: discoveryFailure };
  }

  const repositories: ProjectRepository[] = [];
  for (const project of projects.entries) {
    const document = await tracker.readProject(project.name);
    if (!document.ok) continue;
    const gitRepo = document.value.metadata['Git-Repo'];
    if (
      gitRepo === null ||
      gitRepo === undefined ||
      typeof gitRepo === 'string'
    ) {
      repositories.push({ name: project.name, gitRepo });
    }
  }
  return { ok: true, value: repositories };
}

async function mutationTracker(
  context: SelectionContext,
  reference: string
): Promise<
  CommandOutcome<{ readonly tracker: Tracker; readonly project: string }>
> {
  const separator = reference.indexOf('/');
  if (separator !== -1) {
    const workspaceRoot = await context.openWorkspace(
      context.program.opts().workspace
    );
    return successfulSelection(
      createTracker(workspaceRoot),
      reference.slice(0, separator)
    );
  }
  return selectedTracker(context);
}

function successfulSelection(
  tracker: Tracker,
  project: string
): CommandOutcome<{ readonly tracker: Tracker; readonly project: string }> {
  return { ok: true, value: { tracker, project } };
}

function validMutationReference(reference: string): boolean {
  if (isTicketSelector(reference)) return true;
  writeCommandFailure({
    kind: 'message',
    message: `Invalid ticket selector: ${reference}`,
  });
  return false;
}

/** Name the command and its operands, such as `tickets move 001-a done`. */
function syncCommitMessage(command: CommandUnknownOpts): string {
  const names: string[] = [];
  let current = command;
  while (current.parent !== null) {
    names.unshift(current.name());
    current = current.parent;
  }
  return ['tickets', ...names, ...command.args].join(' ').replace(/\s+/gu, ' ');
}

function workspaceRootFor(workspace: string | undefined): string {
  return resolve(workspace ?? join(homedir(), '.local/state/tickets'));
}

async function validateEmbeddedProject(
  project: Project,
  referenceWorkspaceRoot: string,
  validateDefaultStatus = true
): Promise<CommandOutcome<Tracker>> {
  const tracker = createEmbeddedTracker(project, referenceWorkspaceRoot);
  const validation = await tracker.validateProject(project.name, {
    defaultStatus: validateDefaultStatus,
  });
  return validation.ok
    ? { ok: true, value: tracker }
    : {
        ok: false,
        failure: { kind: 'diagnostic', diagnostic: validation.diagnostic },
      };
}

async function pathIsMissing(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
  }
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export async function run(
  argv: string[] = process.argv,
  dependencies: CliDependencies = {}
): Promise<void> {
  const executablePath = getTicketsExecutablePath();
  if (argv[2] === '--update-worker') {
    if (executablePath !== undefined) await runUpdaterWorker();
    return;
  }

  const updateConfig = await getUpdateConfigFromFile();
  const autoUpdateResult =
    executablePath === undefined
      ? { message: undefined }
      : await handleAutoUpdate(
          version,
          updateConfig.behavior,
          updateConfig.checkIntervalHours
        ).catch(() => ({ message: undefined }));

  try {
    await createProgram({
      ...dependencies,
      executablePath: dependencies.executablePath ?? executablePath,
      updateMessage: dependencies.updateMessage ?? autoUpdateResult.message,
    }).parseAsync(argv);
  } catch (error) {
    if (isExpectedCommanderExit(error)) {
      assignUsageExitCode(error.exitCode);
      return;
    }
    writeUnexpectedFailure(error);
  }
}

function commanderExit(exitCode: number): never {
  throw {
    [commanderExitMarker]: true,
    exitCode,
  } satisfies ExpectedCommanderExit;
}

function isExpectedCommanderExit(
  error: unknown
): error is ExpectedCommanderExit {
  return (
    typeof error === 'object' && error !== null && commanderExitMarker in error
  );
}

if (import.meta.main) {
  await run();
}
