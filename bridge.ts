#!/usr/bin/env bun
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { install, type Pi } from './integration';
import { reports } from './workflow';

type Fields = Readonly<Record<string, unknown>>;

// Also loaded as a session-only Pi extension, after T3's own extension. T3
// retains the MCP transport, permission checks, session and task ownership.
const t3Prefix = 'mcp__t3-code__';
const capabilities = t3Prefix + 'orchestrator_capabilities';
const delegate = t3Prefix + 'delegate_task';
const cancel = t3Prefix + 'task_cancel';

type PromptEvent = {
  prompt?: string;
  systemPrompt: string;
  systemPromptOptions?: { sections?: Record<string, string>; forceSystemPrompt?: string };
};
// Senpi can rebuild its active list after the first assistant message, or on
// restore/model change. Reconcile before tool dispatch as well as at startup.
const refreshEvents = [
  'session_start',
  'model_select',
  'session_tree',
  'agent_start',
  'turn_start',
  'message_end',
  'tool_call',
] as const;
type Extension = {
  getAllTools(): { name: string; sourceInfo?: { path?: string } }[];
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  events?: { emit(name: string, data: Fields): void };
  on(name: (typeof refreshEvents)[number], fn: (event?: Fields) => void | Promise<void>): void;
  on(name: 'session_shutdown', fn: () => void): void;
  on(name: 'tool_result' | 'message_start', fn: (event: Fields) => void): void;
  on(name: 'before_agent_start', fn: (event: PromptEvent) => { systemPrompt: string } | void): void;
};

function explicitExtension(args: string[], path: string) {
  return args.some(
    (arg, i) =>
      ((arg === '--extension' || arg === '-e') && args[i + 1] === path) ||
      arg === '--extension=' + path ||
      arg === '-e=' + path
  );
}

export function withT3Routing(args: string[], env: NodeJS.ProcessEnv, self: string) {
  const extension = env.T3_PI_MCP_EXTENSION_PATH;
  if (
    !env.T3CODE_THREAD_ID ||
    !extension ||
    !explicitExtension(args, extension) ||
    explicitExtension(args, self) ||
    args.some((a) => /^(?:--no-tools|-nt|--tools|-t|--exclude-tools|-xt|--no-extensions)(?:=|$)/.test(a))
  )
    return args;
  return [...args, '--extension', self];
}

export function activateDelegation(pi: Extension, extension: string): boolean {
  const names = [capabilities, delegate, cancel];
  const tools = pi.getAllTools();
  // Never activate a duplicate or a similarly named project/third-party tool.
  const trusted = names.filter((name) => {
    const entries = tools.filter((t) => t.name === name);
    const path = entries[0]?.sourceInfo?.path;
    return entries.length === 1 && !!path && resolve(path) === resolve(extension);
  });
  if (!trusted.includes(capabilities) || !trusted.includes(delegate)) return false;
  const current = pi.getActiveTools();
  const missing = trusted.filter((name) => !current.includes(name));
  if (missing.length) pi.setActiveTools([...current, ...missing]);
  const active = pi.getActiveTools();
  return active.includes(capabilities) && active.includes(delegate);
}

const routing = [
  '## T3 OmO Bridge',
  'For T3 subagents (T3 서브에이전트), T3-managed child threads, or delegate_task by name, use the actual T3 delegate_task tool. Native OmO task/workflow only shows provider-owned progress. Never substitute it for a T3 child, and never create a top-level thread for a subagent.',
  'Follow T3 orchestration rules. The exact public names are mcp__t3-code__orchestrator_capabilities and mcp__t3-code__delegate_task. Use these active tools directly, without tool_search. In JS eval the equivalent is await tool["mcp__t3-code__delegate_task"](args).',
  'Check capabilities once per thread before the first delegation. Use target.providerInstanceId "omo_bridge" for OmO Bridge workers, and the requested model as target.model. For parallel jobs use mode "async", one unique stable clientRequestId per child, and submit independent calls together. Keep each taskId, childThreadId and link. Follow each returned next instruction, never poll a running delegate. Do not retry an uncertain submission with a new ID.',
  'To dispatch a batch, use one JS eval with Promise.allSettled(jobs.map(job => tool["mcp__t3-code__delegate_task"](job))). Preserve individual receipts and handle each error. When T3 promises a completion wake, finish this turn after independent work. On notification, account for every child ID in the batch before verifying the final result.',
  'When assigned a child task do it yourself unless the assignment explicitly asks for further delegation. Keep explicitly requested native OmO workflows native.',
].join('\n');

// T3 already wakes the parent. Tell Senpi about that external source so its
// todo backstop does not start extra turns while the same children are running.
// This is an in-memory hint only. It never starts, settles or cancels a task.
export class DelegationWake {
  private pending = new Map<string, string>();
  constructor(private publish: (count: number) => void) {}

  result(event: Fields) {
    if (
      event.toolName !== delegate ||
      event.isError ||
      !record(event.details) ||
      event.details.server !== 't3-code' ||
      event.details.tool !== 'delegate_task' ||
      !Array.isArray(event.content)
    )
      return;
    for (const part of event.content) {
      if (!record(part) || part.type !== 'text' || typeof part.text !== 'string') continue;
      let receipt: unknown;
      try {
        receipt = JSON.parse(part.text);
      } catch {
        continue;
      }
      if (!record(receipt)) continue;
      const { taskId, childThreadId, status, next } = receipt;
      const remote = record(receipt.remoteChild) ? receipt.remoteChild.threadId : undefined;
      const linked =
        typeof remote === 'string' &&
        remote.length > 0 &&
        typeof taskId === 'string' &&
        taskId.includes('%3Aremote-delegate%3A');
      if (
        typeof taskId !== 'string' ||
        !taskId.startsWith('node:delegated-task:') ||
        (!linked &&
          (typeof childThreadId !== 'string' || !childThreadId.startsWith('thread:delegated-task:'))) ||
        !['preparing', 'queued', 'starting', 'running'].includes(String(status)) ||
        typeof next !== 'string' ||
        !next.includes('Completion wakes this thread') ||
        this.pending.has(taskId)
      )
        continue;
      this.pending.set(taskId, String(linked ? remote : childThreadId));
      this.publish(this.pending.size);
    }
  }

  received(input: unknown) {
    if (!this.pending.size || typeof input !== 'string') return;
    const before = this.pending.size;
    for (const { task, thread } of reports(input)) {
      if (!thread || this.pending.get(task) === thread) this.pending.delete(task);
    }
    if (this.pending.size !== before) this.publish(this.pending.size);
  }

  settled(taskId: string, childThreadId: string) {
    if (this.pending.get(taskId) !== childThreadId) return;
    this.pending.delete(taskId);
    this.publish(this.pending.size);
  }

  clear() {
    if (!this.pending.size) return;
    this.pending.clear();
    this.publish(0);
  }
}

// Senpi's startup discovery can replace the active set asynchronously after
// a session/model selection. A direct call reaches tool_call, but eval checks
// its nested tool against that active set *before* emitting a nested hook.
// Only a cold, explicit T3 eval needs the short startup window. Never replay
// an interrupted tool, and never delay unrelated eval or a warm session.
export function nestedStartupDelay(event: Fields | undefined, until: number, now = performance.now()) {
  if (until <= now || event?.toolName !== 'eval' || !record(event.input)) return 0;
  const code = event.input.code;
  return typeof code === 'string' && /mcp__t3[-_]code__/.test(code) ? Math.min(900, until - now) : 0;
}

export default function t3Routing(pi: Extension) {
  const extension = process.env.T3_PI_MCP_EXTENSION_PATH;
  if (!extension || !process.env.T3CODE_THREAD_ID) return;
  const wake = new DelegationWake((activeCount) => {
    pi.events?.emit('wake_source_state', { source: 't3-delegated-tasks', kind: 'children', activeCount });
  });
  const runtime = pi as unknown as Pi;
  const bridge =
    typeof runtime.registerTool === 'function' &&
    typeof runtime.executeTool === 'function' &&
    typeof runtime.getCommands === 'function'
      ? install(runtime, extension, import.meta.path, process.env.T3CODE_THREAD_ID, (taskId, childThreadId) =>
          wake.settled(taskId, childThreadId)
        )
      : undefined;
  const refresh = () => {
    const ready = activateDelegation(pi, extension);
    bridge?.refresh();
    return ready;
  };
  let startupUntil = 0;
  for (const name of refreshEvents) {
    pi.on(name, (event) => {
      if (name === 'model_select' || name === 'session_start' || name === 'session_tree')
        startupUntil = performance.now() + 900;
      if (name === 'tool_call') {
        const delay = nestedStartupDelay(event, startupUntil);
        if (delay > 0)
          return new Promise<void>((resolve) => setTimeout(resolve, delay)).then(() => {
            refresh();
          });
      }
      if (name === 'session_start' || name === 'session_tree') {
        wake.clear();
        bridge?.reset();
      }
      refresh();
    });
  }
  pi.on('session_shutdown', () => {
    wake.clear();
  });
  pi.on('tool_result', (event) => {
    wake.result(event);
    // Senpi may rebuild the active loadout while a code-mode tool is
    // executing. Restore the owned entry points once that call completes.
    if (
      event.toolName === 'eval' ||
      (typeof event.toolName === 'string' && event.toolName.startsWith(t3Prefix))
    )
      refresh();
  });
  pi.on('message_start', ({ message }) => {
    if (!record(message) || message.role !== 'user' || !Array.isArray(message.content)) return;
    for (const part of message.content)
      if (record(part) && part.type === 'text') {
        wake.received(part.text);
        bridge?.notice(part.text);
      }
  });
  pi.on('before_agent_start', (event) => {
    wake.received(event.prompt);
    bridge?.notice(event.prompt);
    const ready = refresh();
    const common = ready
      ? routing
      : 'T3 OmO Bridge could not activate the T3 delegation tools. If T3 subagents are requested, report that limitation and do not substitute native workers.';
    const instructions = [common, bridge?.guidance(event.prompt ?? '', ready)].filter(Boolean).join('\n');
    const options = event.systemPromptOptions;
    if (options?.sections && options.forceSystemPrompt === undefined) {
      options.sections.t3_omo_bridge = instructions;
      return;
    }
    return { systemPrompt: event.systemPrompt + '\n\n' + instructions };
  });
}

function record(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function outcome(status: unknown) {
  switch (status) {
    case 'pending':
    case 'running':
      return 'running';
    case 'completed':
      return 'stop';
    case 'error':
    case 'failed':
    case 'lost':
      return 'error';
    case 'interrupted':
    case 'cancelled':
      return 'aborted';
    default:
      return undefined;
  }
}

function progress(item: Fields) {
  if (record(item.awaiting_input)) {
    return text(item.awaiting_input.explanation) ?? '입력 대기';
  }
  const live = record(item.live_progress) ? item.live_progress : {};
  const action = text(live.current_tool) ?? text(live.activity) ?? text(item.status);
  return typeof live.tool_calls === 'number' ? `${action} · 도구 ${live.tool_calls}회` : action;
}

// A successful stop only tells us how the worker ended. Surface missing
// evidence without changing OmO's result (some tasks legitimately use no tools).
function completionNote(item: Fields) {
  if (record(item.run_stats) && item.run_stats.tool_calls === 0) return '도구 0회 · 결과 확인 필요';
  if (!text(item.final_response)) return '최종 응답 없음 · 결과 확인 필요';
  if (item.final_response_truncated === true) return '응답 일부만 표시';
  return undefined;
}

// Pi keys each native subagent by (toolCallId, step). Keep that pair stable
// even when the order of the full OmO task list changes.
export class Projection {
  private readonly active = new Map<string, string>();
  private readonly finished = new Map<string, number>();
  private readonly updated = new Map<string, number>();
  private turnStarted = Infinity;
  private settled: string | undefined;
  private readonly waiting = new Set<string>();

  get holding() {
    return this.settled !== undefined;
  }
  get activeCount() {
    return this.active.size;
  }

  release(): readonly string[] {
    if (!this.settled) return [];
    const frame = this.settled;
    this.settled = undefined;
    return [frame];
  }

  translate(line: string): readonly string[] {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch (error) {
      if (error instanceof SyntaxError) return [line];
      throw error;
    }
    if (!record(event)) return [line];
    if (event.type === 'agent_start') {
      this.turnStarted = Date.now();
      // Old terminal records will be filtered by creation time on each turn.
      // Keep only currently running workers across a turn boundary.
      for (const id of this.finished.keys()) this.updated.delete(id);
      this.finished.clear();
      // OmO can wake itself when the DAG completes. Preserve the native order.
      return [...this.release(), line];
    }
    // Pi stops accepting tool updates immediately after settling. OmO can
    // settle its coordinator while workers continue, so keep that boundary
    // open until the last worker reports, without holding any tool traffic.
    if (event.type === 'agent_settled') {
      if (this.active.size && !this.waiting.size && event.aborted !== true) {
        this.settled = line;
        return [];
      }
      return [...this.release(), line];
    }
    if (
      event.type === 'extension_ui_request' &&
      ['confirm', 'select', 'input', 'editor'].includes(String(event.method))
    ) {
      return [...this.release(), line];
    }
    if (
      event.type === 'response' &&
      ['abort', 'shutdown', 'new_session', 'switch_session'].includes(String(event.command))
    ) {
      return [...this.release(), line];
    }
    if (event.type !== 'extension_event' || event.name !== 'omo.task.updated') return [line];
    if (!record(event.data) || !Array.isArray(event.data.tasks)) return [line];

    const output: string[] = [];
    for (const item of event.data.tasks) {
      if (!record(item)) continue;
      const id = text(item.task_id);
      const reason = outcome(item.status);
      if (!id || !reason || !Number.isFinite(this.turnStarted)) continue;
      const done = reason !== 'running';
      const prior = this.active.get(id);
      const timestamp = Date.parse(text(item.updated_at) ?? '');
      const last = this.updated.get(id);
      if (last !== undefined && timestamp < last) continue;
      if (!done && this.finished.has(id) && timestamp <= (this.finished.get(id) ?? 0)) continue;
      // Resuming a session sends its history, including already finished jobs.
      if (
        done &&
        !prior &&
        (this.finished.has(id) || !(Date.parse(text(item.created_at) ?? '') >= this.turnStarted))
      )
        continue;
      if (Number.isFinite(timestamp)) this.updated.set(id, timestamp);
      if (!done && record(item.awaiting_input)) this.waiting.add(id);
      else this.waiting.delete(id);
      const label = text(item.task_summary) ?? text(item.name) ?? text(item.description) ?? id;
      const note = reason === 'stop' ? completionNote(item) : undefined;
      const agent = note ? `[${note}] ${label}` : label;
      const task = text(item.description) ?? label;
      const effective = item.effective_model;
      const model = (record(effective) ? text(effective.display) : text(effective)) ?? text(item.model);
      const error = text(item.error_message) ?? text(item.failure_reason) ?? text(item.failure_kind);
      const message = done
        ? [note, text(item.final_response) ?? error].filter(Boolean).join('\n')
        : progress(item);
      const signature = JSON.stringify([agent, model, message]);
      if (!done && prior === signature) continue;
      const common = { toolName: 'subagent', toolCallId: `omo-${id}`, args: { agent, task } };
      if (!prior) output.push(JSON.stringify({ ...common, type: 'tool_execution_start' }));
      const failed = reason === 'error';
      const result = {
        content: [],
        details: {
          results: [
            {
              agent,
              task,
              model,
              step: 0,
              finished: done,
              exitCode: failed ? 1 : 0,
              stopReason: done ? reason : undefined,
              errorMessage: error,
              messages: message ? [{ role: 'assistant', content: [{ type: 'text', text: message }] }] : [],
            },
          ],
        },
      };
      if (done) {
        output.push(JSON.stringify({ ...common, type: 'tool_execution_end', result, isError: failed }));
        this.active.delete(id);
        this.finished.set(id, timestamp);
      } else {
        output.push(JSON.stringify({ ...common, type: 'tool_execution_update', partialResult: result }));
        this.finished.delete(id);
        this.active.set(id, signature);
      }
    }
    if (this.waiting.size) output.push(...this.release());
    return output;
  }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const rpc = args.includes('--mode=rpc') || args.some((v, i) => v === '--mode' && args[i + 1] === 'rpc');
  const env = { ...process.env };
  if (rpc) {
    const capabilities = new Set(env.SENPI_RPC_CLIENT_CAPABILITIES?.split(',').filter(Boolean));
    capabilities.add('extension_events');
    env.SENPI_RPC_CLIENT_CAPABILITIES = [...capabilities].join(',');
  }
  const forwarded = rpc ? withT3Routing(args, env, import.meta.path) : args;
  // Keep each private language server release on its own daemon. A running
  // daemon keeps its old PATH, and older servers cannot confirm a second
  // clean edit via the typescript.tsserverRequest command.
  if (forwarded !== args && !env.OMO_LSP_DAEMON_DIR) {
    const root = resolve(homedir(), '.local/share/omo-t3-bridge');
    const version = '5.3.0';
    const directory = resolve(root, 'typescript-' + version, 'bin');
    if (existsSync(resolve(directory, 'typescript-language-server'))) {
      env.OMO_LSP_DAEMON_DIR = resolve(root, 'lsp-daemon-' + version);
      env.PATH = [directory, ...(env.PATH ?? '').split(':').filter((p) => p && p !== directory)].join(':');
    }
  }
  if (forwarded !== args && !env.OMO_AST_GREP_SG_PATH) {
    const binary = resolve(homedir(), '.local/share/omo-t3-bridge/bin/ast-grep');
    if (existsSync(binary)) {
      env.OMO_AST_GREP_SG_PATH = binary;
      // The bundled MCP process can inherit PATH while filtering custom env.
      // Append only for this child and never shadow an existing executable.
      const directory = resolve(binary, '..');
      if (!env.PATH?.split(':').includes(directory))
        env.PATH = env.PATH ? env.PATH + ':' + directory : directory;
    }
  }
  const child = Bun.spawn([`${homedir()}/.local/bin/omo`, ...forwarded], {
    env,
    stdin: 'inherit',
    stdout: rpc ? 'pipe' : 'inherit',
    stderr: 'inherit',
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => child.kill(sig));
  }
  if (child.stdout) {
    const projection = new Projection();
    const lines = createInterface({ input: Readable.fromWeb(child.stdout), crlfDelay: Infinity });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waitingForNextWave = false;
    const release = () => {
      timer = undefined;
      for (const frame of projection.release()) process.stdout.write(frame + '\n');
    };
    for await (const line of lines) {
      const frames = projection.translate(line);
      for (const frame of frames) {
        if (!process.stdout.write(frame + '\n')) await once(process.stdout, 'drain');
      }
      // Completion and the next wave need not be in the same RPC frame.
      // Never hold a silent or disconnected worker indefinitely.
      const draining = projection.activeCount === 0;
      if (!projection.holding) {
        if (timer) clearTimeout(timer);
        timer = undefined;
      } else if (!timer || draining !== waitingForNextWave || (!draining && frames.length)) {
        if (timer) clearTimeout(timer);
        waitingForNextWave = draining;
        timer = setTimeout(release, draining ? 1800 : 120000);
      }
    }
    if (timer) clearTimeout(timer);
    release();
  }
  process.exitCode = await child.exited;
}
