import 'dotenv/config';
import path from 'node:path';
import { openDatabase } from './infra/store/db.js';
import { TaskStore } from './infra/store/taskStore.js';
import { EventLog } from './infra/store/eventLog.js';
import { ToolCache } from './infra/store/toolCache.js';
import { FsWorkspace } from './infra/workspace/fsWorkspace.js';
import { DeepSeekLlmClient, LlmGatewayError } from './infra/llm/deepseekClient.js';
import { ToolRegistry } from './infra/tools/registry.js';
import { createBuiltinTools } from './infra/tools/builtinTools.js';
import { DigitalEmployeeEngine, SimulatedCrashError } from './infra/runtime/engine.js';
import { renderTraceMarkdown } from './infra/observability/traceRenderer.js';
import { getEmployeeSpec, listEmployeeSpecs } from './employees/registry.js';
import type { FaultConfig } from './infra/types.js';

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = 'help', ...rest] = argv;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === '--') continue;
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = rest[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, positionals, flags };
}

function parseFaults(flags: Record<string, string | boolean>): FaultConfig {
  const faults: FaultConfig = {};
  if (typeof flags['crash-after-step'] === 'string') {
    const n = Number(flags['crash-after-step']);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error('--crash-after-step must be a positive integer');
    }
    faults.crashAfterStep = n;
  }
  if (typeof flags['inject-fault'] === 'string') {
    const items = flags['inject-fault']
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    for (const item of items) {
      if (item === 'llm_503_once') faults.llm503Once = true;
      else if (item === 'fetch_timeout_once') faults.fetchTimeoutOnce = true;
      else throw new Error(`Unknown fault injection token: ${item}`);
    }
  }
  return faults;
}

function printUsage(): void {
  console.log(`
Research Digital Employee CLI

Commands:
  pnpm start -- --goal "<research task>" [--employee researcher] [--max-steps 36]
                [--crash-after-step N] [--inject-fault llm_503_once,fetch_timeout_once]
  pnpm resume -- <task_id> [--max-steps 36]
  pnpm status -- <task_id>
  pnpm list
  pnpm trace -- <task_id> [--export]

Registered employees:
${listEmployeeSpecs()
  .map(e => `  - ${e.id}: ${e.displayName}`)
  .join('\n')}
`);
}

function createRuntimeContext(
  dataDir: string,
  faults: FaultConfig,
  currentStepRef: { taskId: string; step: number }
) {
  const dbPath = path.join(dataDir, 'runtime.db');
  const workspacesDir = path.join(dataDir, 'workspaces');
  const db = openDatabase(dbPath);
  const taskStore = new TaskStore(db);
  const eventLog = new EventLog(db);
  const toolCache = new ToolCache(db);

  const apiKey = process.env.DEEPSEEK_API_KEY || process.env.LLM_API_KEY;
  if (!apiKey) {
    throw new Error(
      'Missing DEEPSEEK_API_KEY (or LLM_API_KEY). Copy .env.example to .env and fill in your key.'
    );
  }

  let injectedLlm503Fired = false;
  const llm = new DeepSeekLlmClient({
    apiKey,
    baseURL: process.env.LLM_BASE_URL || 'https://api.deepseek.com',
    model: process.env.LLM_MODEL || 'deepseek-flash',
    beforeAttempt: () => {
      if (faults.llm503Once && !injectedLlm503Fired) {
        injectedLlm503Fired = true;
        throw new LlmGatewayError('Injected transient upstream 503 Service Unavailable', true, 503);
      }
    },
    onRetry: ev => {
      console.warn(
        `[llm.retry] attempt ${ev.attempt}/${ev.maxAttempts} failed (${ev.statusCode ?? 'net'}: ${ev.reason}), backing off ${ev.delayMs}ms`
      );
      if (currentStepRef.taskId) {
        eventLog.record({
          taskId: currentStepRef.taskId,
          step: currentStepRef.step,
          kind: 'llm.retry',
          payload: { ...ev },
        });
      }
    },
  });

  const toolRegistry = new ToolRegistry();
  for (const tool of createBuiltinTools({ searxngUrl: process.env.SEARXNG_URL })) {
    toolRegistry.register(tool);
  }

  const createWorkspace = (taskId: string) => new FsWorkspace(workspacesDir, taskId);

  const engine = new DigitalEmployeeEngine({
    taskStore,
    eventLog,
    toolCache,
    toolRegistry,
    llm,
    createWorkspace,
    onLog: line => {
      const stepMatch = /^\[step (\d+)/.exec(line);
      if (stepMatch) currentStepRef.step = Number(stepMatch[1]);
      const idMatch = /Task (task_\S+)/.exec(line);
      if (idMatch) currentStepRef.taskId = idMatch[1];
      console.log(line);
    },
  });

  return { db, taskStore, eventLog, engine, createWorkspace };
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  const dataDir = path.resolve(process.env.DATA_DIR || './data');

  if (command === 'help' || flags.help) {
    printUsage();
    return;
  }

  if (command === 'list') {
    const db = openDatabase(path.join(dataDir, 'runtime.db'));
    const store = new TaskStore(db);
    const tasks = store.listTasks(30);
    if (tasks.length === 0) {
      console.log('No tasks found yet.');
      return;
    }
    for (const t of tasks) {
      console.log(
        `${t.id} | ${t.employeeId} | ${t.status.padEnd(11)} | step=${t.currentStep} | tokens=${
          t.totalInputTokens + t.totalOutputTokens
        } | ${t.goal.slice(0, 60)}`
      );
    }
    return;
  }

  if (command === 'status') {
    const taskId = positionals[0];
    if (!taskId) throw new Error('Usage: pnpm status -- <task_id>');
    const db = openDatabase(path.join(dataDir, 'runtime.db'));
    const store = new TaskStore(db);
    const task = store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const ws = new FsWorkspace(path.join(dataDir, 'workspaces'), taskId);
    const files = await ws.listFiles();
    console.log(JSON.stringify({ task, workspaceDir: ws.rootDir, files }, null, 2));
    return;
  }

  if (command === 'trace') {
    const taskId = positionals[0];
    if (!taskId) throw new Error('Usage: pnpm trace -- <task_id> [--export]');
    const db = openDatabase(path.join(dataDir, 'runtime.db'));
    const store = new TaskStore(db);
    const eventLog = new EventLog(db);
    const task = store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const ws = new FsWorkspace(path.join(dataDir, 'workspaces'), taskId);
    const files = await ws.listFiles();
    const md = renderTraceMarkdown(task, eventLog.list(taskId), files);
    console.log(md);
    if (flags.export) {
      const saved = await ws.writeFile('trace_report.md', md);
      console.log(`Exported trace report -> ${path.join(ws.rootDir, saved.path)}`);
    }
    return;
  }

  if (command === 'start' || command === 'resume') {
    const faults = parseFaults(flags);
    const maxSteps =
      typeof flags['max-steps'] === 'string' ? Number(flags['max-steps']) : undefined;
    const maxTotalTokens =
      typeof flags['max-tokens'] === 'string' ? Number(flags['max-tokens']) : undefined;
    const budgetOverride =
      maxSteps || maxTotalTokens
        ? {
            ...(maxSteps ? { maxSteps } : {}),
            ...(maxTotalTokens ? { maxTotalTokens } : {}),
          }
        : undefined;
    const stepRef = { taskId: '', step: 0 };
    const { taskStore, eventLog, engine, createWorkspace } = createRuntimeContext(
      dataDir,
      faults,
      stepRef
    );

    const abortController = new AbortController();
    process.once('SIGINT', () => {
      console.warn('\n[SIGINT] Gracefully interrupting after saving checkpoint...');
      abortController.abort();
    });

    try {
      let outcome;
      if (command === 'start') {
        const goal = typeof flags.goal === 'string' ? flags.goal : positionals.join(' ');
        if (!goal.trim()) {
          throw new Error('Missing --goal "<research task>"');
        }
        const employeeId = typeof flags.employee === 'string' ? flags.employee : 'researcher';
        const spec = getEmployeeSpec(employeeId);
        outcome = await engine.startTask(spec, goal.trim(), {
          budgetOverride,
          faults,
          signal: abortController.signal,
        });
      } else {
        const taskId = positionals[0];
        if (!taskId) throw new Error('Usage: pnpm resume -- <task_id>');
        stepRef.taskId = taskId;
        const existing = taskStore.getTask(taskId);
        if (!existing) throw new Error(`Task not found: ${taskId}`);
        const spec = getEmployeeSpec(existing.employeeId);
        outcome = await engine.resumeTask(spec, taskId, {
          budgetOverride,
          faults,
          signal: abortController.signal,
        });
      }

      const ws = createWorkspace(outcome.task.id);
      const files = await ws.listFiles();
      const traceMd = renderTraceMarkdown(outcome.task, eventLog.list(outcome.task.id), files);
      await ws.writeFile('trace_report.md', traceMd);

      console.log('\n=== Run Summary ===');
      console.log(`Task ID:     ${outcome.task.id}`);
      console.log(`Status:      ${outcome.task.status}`);
      console.log(`Workspace:   ${ws.rootDir}`);
      if (outcome.task.finalReportPath) {
        console.log(`Deliverable: ${path.join(ws.rootDir, outcome.task.finalReportPath)}`);
      }
      console.log(`Trace File:  ${path.join(ws.rootDir, 'trace_report.md')}`);
    } catch (err) {
      if (err instanceof SimulatedCrashError) {
        console.error(`\n[CRASH SIMULATED] ${err.message}`);
        console.error(`Inspect trace: pnpm trace -- ${stepRef.taskId}`);
        console.error(`Resume task:   pnpm resume -- ${stepRef.taskId}`);
        process.exitCode = 1;
        return;
      }
      throw err;
    }
    return;
  }

  printUsage();
  process.exitCode = 1;
}

main().catch(err => {
  console.error('[ERROR]', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
