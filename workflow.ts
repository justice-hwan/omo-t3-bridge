// T3-owned dependency graphs. Only call registered T3 tools via the Pi adapter.
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stamp, toolKind, type Evidence } from './dag-model';
import {
  allocate,
  assess,
  checkBindings,
  compile,
  fingerprint,
  gate,
  modelFor,
  options,
  placement,
  policy,
  preflight,
  repair,
  resolveTask,
  roles,
  submitted,
  type Policy,
  type ResultType,
  type Settings,
  type Target,
} from './coordinator';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { fields, isMap, list, name, required, type ObjectMap } from './validation';
export { isMap, type ObjectMap } from './validation';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
// Validate action-specific fields before touching a run. In particular, a
// malformed single-node selector must never turn into a whole-graph action.
const allowed: Record<string, string[]> = {
  plan: ['definition'],
  start: ['definition', 'panel'],
  panel: ['run_id', 'panel'],
  save: ['name', 'definition'],
  load: ['name', 'key'],
  run_saved: ['name', 'key', 'panel'],
  list: [],
  overview: [],
  attach: ['run_id'],
  snapshot: ['run_id'],
  wait: ['run_id', 'detach'],
  advance: ['run_id'],
  cancel: ['run_id', 'node_id', 'reason'],
  retry: ['run_id', 'node_id', 'node_ids', 'prompt'],
  send: ['run_id', 'node_id', 'message'],
  amend: ['run_id', 'definition'],
  review: ['run_id', 'node_id', 'evidence', 'outcome'],
  reconcile: ['run_id', 'node_id'],
};
export const actions = Object.keys(allowed);
type Role = (typeof roles)[number];
export type Spec = {
  id: string;
  title: string;
  prompt: string;
  role: Role;
  dependsOn: string[];
  category?: string;
  model?: string;
  load_skills: string[];
  isolation: 'shared' | 'worktree';
  device?: string;
  workspace?: string;
  baseCommit?: string;
  resultType?: ResultType;
  writes?: string[];
};
export type Definition = {
  key: string;
  name: string;
  nodes: Spec[];
  parallelism: number;
  coordinator?: Settings;
};
export function definition(input: unknown): Definition {
  if (!isMap(input)) throw Error('definition is required');
  fields(input, ['key', 'name', 'nodes', 'parallelism', 'coordinator']);
  const key = name(input.key, 'graph key');
  if (/^dag_[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(key))
    throw Error('Graph keys cannot look like generated run IDs');
  const coordinator = 'coordinator' in input ? options(input.coordinator, key) : undefined;
  const parallelism = input.parallelism ?? (coordinator ? 4 : 12);
  if (
    typeof parallelism !== 'number' ||
    !Number.isSafeInteger(parallelism) ||
    parallelism < 1 ||
    parallelism > 64
  )
    throw Error('parallelism must be an integer from 1 to 64');
  if (!Array.isArray(input.nodes) || !input.nodes.length || input.nodes.length > 256)
    throw Error('Expected 1 to 256 nodes');
  const ids = new Set<string>();
  const nodes = input.nodes.map((n): Spec => {
    if (!isMap(n)) throw Error('Invalid node');
    fields(n, [
      'id',
      'prompt',
      'dependsOn',
      'title',
      'task_summary',
      'description',
      'label',
      'role',
      'category',
      'model',
      'load_skills',
      'isolation',
      'device',
      'workspace',
      'writes',
      'baseCommit',
      'resultType',
    ]);
    const id = name(n.id, 'node id');
    if (coordinator && id === gate) throw Error('Reserved review ID');
    if (ids.has(id)) throw Error('Duplicate node ' + id);
    ids.add(id);
    const title = required(n.title ?? n.task_summary ?? n.label ?? n.description ?? id, 'title', 180);
    if (/[\r\n]/.test(title)) throw Error('Titles must be one line');
    const role = (n.role ?? 'general') as Role;
    if (!roles.includes(role)) throw Error('Invalid role');
    const isolation = n.isolation ?? 'shared';
    if (isolation !== 'shared' && isolation !== 'worktree') throw Error('Invalid isolation');
    return {
      id,
      title,
      role,
      isolation,
      ...placement(n, coordinator),
      prompt: required(n.prompt, 'prompt', 40000),
      ...(n.category !== undefined ? { category: name(n.category, 'category') } : {}),
      ...(n.model !== undefined ? { model: required(n.model, 'model') } : {}),
      load_skills: list(n.load_skills, 'skill'),
      dependsOn: list(n.dependsOn, 'dependency').sort(),
    };
  });
  const ready = new Set<string>();
  for (const n of nodes) for (const d of n.dependsOn) if (!ids.has(d)) throw Error('Unknown dependency ' + d);
  while (ready.size !== nodes.length) {
    const before = ready.size;
    for (const n of nodes) if (n.dependsOn.every((d) => ready.has(d))) ready.add(n.id);
    if (before === ready.size) throw Error('Dependency cycle');
  }
  const out = {
    key,
    name: required(input.name ?? key, 'name'),
    nodes,
    parallelism,
    ...(coordinator ? { coordinator } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(out)) > 800000) throw Error('Graph too large. Split into phases.');
  return out;
}
function preview(plan: Definition, p: Policy, inherited: string) {
  const ready = new Set<string>(),
    groups: string[][] = [];
  while (ready.size < plan.nodes.length) {
    const group = plan.nodes
      .filter((n) => !ready.has(n.id) && n.dependsOn.every((d) => ready.has(d)))
      .map((n) => n.id);
    if (!group.length) throw Error('Dependency cycle');
    groups.push(group);
    for (const id of group) ready.add(id);
  }
  return {
    key: plan.key,
    name: plan.name,
    parallelism: plan.parallelism,
    levels: groups,
    firstDispatch: groups[0].slice(0, plan.parallelism),
    ...(plan.coordinator
      ? { project: plan.coordinator.project, reviewer: gate, devices: plan.coordinator.devices }
      : {}),
    nodes: plan.nodes.map(({ prompt, ...node }) =>
      plan.coordinator ? { ...node, model: modelFor(node as Spec, plan.coordinator, p, inherited) } : node
    ),
    submitted: false,
    note: 'Dependency levels only. A free slot can start any ready node as its own dependencies finish. No state saved or T3 call made.',
  };
}
type State =
  | 'pending'
  | 'submitting'
  | 'running'
  | 'review'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'cancel_requested'
  | 'unknown'
  | 'skipped';
type Notice = 'completed' | 'failed' | 'cancelled' | 'interrupted';
export type Job = {
  id: string;
  state: State;
  attempt: number;
  request?: string;
  taskId?: string;
  childThreadId?: string;
  childRunId?: string;
  link?: string;
  notice?: Notice;
  reason?: string;
  model?: string;
  started?: string;
  observed?: string;
  checked?: string;
  execution?: Evidence;
  target?: Target;
  expectedBase?: string;
  baseCommit?: string;
  resultType?: ResultType;
  result?: string;
  evidence?: string;
  rework?: string;
};
export type Run = {
  id: string;
  plan: Definition;
  created: string;
  stop: boolean;
  jobs: Job[];
  history: Job[];
  revision: number;
  inheritedModel: string;
  panel?: boolean;
  routingDigest?: string;
  repair?: { id: string; finding: string };
};
type Caps = { instance: string; model: string; models?: string[] };
type Saved = Definition & { alias?: string };
type Book = { format: 1; thread: string; runs: Run[]; saved: Saved[]; rev: number; caps?: Caps };
function template(d: Saved): Definition {
  const { alias: _alias, ...plan } = d;
  return plan;
}
function renderTemplate(d: Saved, key: string, when: string): Definition {
  const date = when.slice(0, 10).replaceAll('-', '');
  const datetime = date + '-' + when.slice(11, 19).replaceAll(':', '');
  const expand = (value: string) =>
    value.replaceAll('{{key}}', key).replaceAll('{{date}}', date).replaceAll('{{datetime}}', datetime);
  return definition({
    ...template(d),
    key,
    name: expand(d.name),
    ...(d.coordinator ? { coordinator: { ...d.coordinator, verify: expand(d.coordinator.verify) } } : {}),
    nodes: d.nodes.map((n) => ({ ...n, prompt: expand(n.prompt), title: expand(n.title) })),
  });
}
export interface Journal {
  read(): Book;
  write(book: Book): void;
  overview?(): ObjectMap;
}
export const emptyBook = (thread: string): Book => ({ format: 1, thread, runs: [], saved: [], rev: 0 });
function checkPrivate(path: string, dir: boolean) {
  const f = lstatSync(path);
  if (
    !(dir ? f.isDirectory() : f.isFile() && f.nlink === 1) ||
    (f.mode & 0o077) !== 0 ||
    f.uid !== process.getuid?.()
  )
    throw Error('Unsafe bridge journal path or permissions');
}
// One private journal per parent. Never hold the lock over a network call.
// Conditional commits prevent a stale replacement process dispatching twice.
export class DiskJournal implements Journal {
  readonly directory: string;
  readonly file: string;
  constructor(
    readonly thread: string,
    home = homedir()
  ) {
    this.directory = join(home, '.t3', 'omo-bridge-workflows');
    this.file = join(this.directory, hash(thread) + '.json');
  }
  read(): Book {
    if (!existsSync(this.directory)) return emptyBook(this.thread);
    checkPrivate(this.directory, true);
    if (!existsSync(this.file)) return emptyBook(this.thread);
    checkPrivate(this.file, false);
    const b = JSON.parse(readFileSync(this.file, 'utf8'));
    if (
      b.format !== 1 ||
      b.thread !== this.thread ||
      !Array.isArray(b.runs) ||
      !Array.isArray(b.saved) ||
      !Number.isSafeInteger(b.rev)
    )
      throw Error('Invalid journal. Inspect the saved graph before resuming.');
    return b;
  }
  write(b: Book) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    checkPrivate(this.directory, true);
    const lock = this.file + '.lock',
      tmp = this.file + '.' + randomUUID() + '.tmp';
    const fd = openSync(lock, 'wx', 0o600);
    try {
      if (this.read().rev !== b.rev || b.thread !== this.thread)
        throw Error('Stale graph state. Reattach before continuing.');
      const f = openSync(tmp, 'wx', 0o600);
      try {
        writeFileSync(f, JSON.stringify({ ...b, rev: b.rev + 1 }));
        fsyncSync(f);
      } finally {
        closeSync(f);
      }
      renameSync(tmp, this.file);
      b.rev++;
    } finally {
      closeSync(fd);
      unlinkSync(lock);
      if (existsSync(tmp)) unlinkSync(tmp);
    }
  }
  overview(): ObjectMap {
    const runs: ObjectMap[] = [];
    let skipped = 0;
    const present = existsSync(this.directory);
    if (present) checkPrivate(this.directory, true);
    for (const file of present ? readdirSync(this.directory) : []) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      try {
        const path = join(this.directory, file);
        checkPrivate(path, false);
        if (lstatSync(path).size > 16_000_000) throw Error('Oversized journal');
        const book: Book = JSON.parse(readFileSync(path, 'utf8'));
        if (book.format !== 1 || hash(book.thread) + '.json' !== file) throw Error('Wrong journal');
        for (const r of book.runs) {
          if (!r.plan.coordinator) continue;
          const attention = r.jobs.filter((j) => ['failed', 'review', 'unknown'].includes(j.state));
          runs.push({
            project: r.plan.coordinator.project,
            key: r.plan.key,
            here: book.thread === this.thread,
            created: r.created,
            status: state(r),
            total: r.jobs.length,
            completed: r.jobs.filter((j) => j.state === 'completed').length,
            active: r.jobs.filter(busy).length,
            attention: attention.slice(0, 12).map((j) => j.id),
            attentionCount: attention.length,
            devices: [...new Set(r.jobs.map((j) => j.target?.device).filter(Boolean))],
            workspaces: [...new Set(r.jobs.map((j) => j.target?.workspace).filter(Boolean))].slice(0, 16),
          });
        }
      } catch {
        skipped++;
      }
    }
    runs.sort((a, b) => String(b.created).localeCompare(String(a.created)));
    const grouped = new Map<
      string,
      {
        project: string;
        total: number;
        completed: number;
        active: number;
        attention: number;
        cancelled: number;
      }
    >();
    for (const r of runs) {
      const project = String(r.project);
      const entry = grouped.get(project) ?? {
        project,
        total: 0,
        completed: 0,
        active: 0,
        attention: 0,
        cancelled: 0,
      };
      entry.total++;
      if (r.status === 'completed') entry.completed++;
      else if (r.status === 'cancelled') entry.cancelled++;
      else if (r.status === 'failed' || r.status === 'needs_review') entry.attention++;
      else entry.active++;
      grouped.set(project, entry);
    }
    return {
      projects: [...grouped.values()].slice(0, 100),
      projectCount: grouped.size,
      runs: runs.slice(0, 100),
      total: runs.length,
      skipped,
      scope:
        'Local coordinator journals only. Counts cover all readable runs. Up to 100 recent projects and 100 runs. Manage a run from its own parent.',
    };
  }
}
export type Host = {
  thread: string;
  call: (tool: string, input: ObjectMap, signal?: AbortSignal) => Promise<ObjectMap>;
  model?: string;
  skills?: Set<string>;
  caps?: Caps;
  policy?: () => Policy;
  coordinatorRequested?: boolean;
};
export class Refusal extends Error {}
const busy = (j: Job) => ['submitting', 'running', 'cancel_requested'].includes(j.state);
const bad = (j: Job) => ['failed', 'cancelled', 'skipped'].includes(j.state);
const initial = (id: string, attempt = 1): Job => ({ id, state: 'pending', attempt });
const now = () => new Date().toISOString();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function jobOf(r: Run, id: string) {
  const j = r.jobs.find((j) => j.id === id);
  if (!j) throw Error('Unknown node ' + id);
  return j;
}
function propagate(r: Run) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of r.plan.nodes) {
      const j = jobOf(r, n.id);
      if (j.state !== 'pending') continue;
      if (r.stop || n.dependsOn.some((d) => bad(jobOf(r, d)))) {
        j.state = r.stop ? 'cancelled' : 'skipped';
        changed = true;
      }
    }
  }
}
function runnable(r: Run) {
  return r.stop
    ? []
    : r.plan.nodes.filter(
        (n) =>
          jobOf(r, n.id).state === 'pending' && n.dependsOn.every((d) => jobOf(r, d).state === 'completed')
      );
}
export function state(r: Run) {
  if (r.jobs.some(busy)) return r.stop ? 'cancelling' : 'running';
  if (r.jobs.some((j) => ['unknown', 'review'].includes(j.state))) return 'needs_review';
  if (r.stop) return 'cancelled';
  if (runnable(r).length) return 'ready';
  return r.jobs.every((j) => j.state === 'completed') ? 'completed' : 'failed';
}
function view(r: Run) {
  const status = state(r);
  const received = r.jobs.filter((j) => busy(j) && j.notice).map((j) => j.id);
  return {
    run_id: r.id,
    key: r.plan.key,
    ...(r.panel ? { panel_enabled: true } : {}),
    status,
    ...(r.plan.coordinator
      ? { project: r.plan.coordinator.project, reviewer: gate, reworked: r.repair?.id }
      : {}),
    revision: r.revision,
    nodes: r.jobs.map(({ target, ...j }) => {
      const n = r.plan.nodes.find((n) => n.id === j.id)!;
      const workspace = target?.workspace ?? n.workspace;
      return {
        ...j,
        dependsOn: n.dependsOn,
        ...(target ? { device: target.device } : {}),
        ...(workspace ? { workspace } : {}),
      };
    }),
    ready: runnable(r).map((n) => n.id),
    received,
    next: received.length
      ? 'A terminal receipt already arrived. Call advance once now to verify it before waiting.'
      : status === 'cancelling'
        ? 'Stop requested. Do not report cancellation until confirmed. Do not poll. If no wake arrives, use reconcile on a later recovery request.'
        : status === 'running'
          ? 'Completion wakes this thread. Finish this turn. Do not poll. On the wake call advance once.'
          : status === 'ready'
            ? 'Call advance to dispatch the next ready nodes.'
            : status === 'needs_review'
              ? 'Inspect missing evidence. Never duplicate an unknown submission.'
              : 'Check all required evidence before reporting the outcome.',
  };
}
export function readCapabilities(c: ObjectMap, thread: string): Caps {
  if (
    c.parentThreadId !== thread ||
    c.inheritedProviderInstanceId !== 'omo_bridge' ||
    !isMap(c.features) ||
    c.features.appOwnedSubagents !== true ||
    !Array.isArray(c.providers) ||
    !c.providers.some((p) => isMap(p) && p.providerInstanceId === 'omo_bridge' && p.canRunChildTask !== false)
  )
    throw new Refusal('T3 did not confirm this OmO Bridge parent and its subagent capability.');
  const bridge = c.providers.find((p) => isMap(p) && p.providerInstanceId === 'omo_bridge');
  const models = Array.isArray(bridge?.models)
    ? bridge.models
        .filter(isMap)
        .map((m: ObjectMap) => m.id)
        .filter((m: unknown): m is string => typeof m === 'string')
    : undefined;
  return {
    instance: 'omo_bridge',
    model: required(c.inheritedModel, 'T3 model'),
    ...(models ? { models } : {}),
  };
}
export type Report = { task: string; thread: string; status: Notice };
export function reports(text: string): Report[] {
  const pattern =
    /^Delegated task (node:delegated-task:\S+) (?:.*?in child thread (thread:delegated-task:\S+)|\(.*?\)) \[(completed|failed|cancelled|interrupted)\]:/gm;
  return Array.from(text.matchAll(pattern), (m) => ({
    task: m[1],
    thread: m[2] ?? '',
    status: m[3] as Notice,
  })).filter((x) => x.thread || x.task.includes('%3Aremote-delegate%3A'));
}
const requestId = (r: Run, j: Job) =>
  'omo-' + r.id.slice(4) + '-' + hash(j.id).slice(0, 12) + '-' + j.attempt;
function childTask(n: Spec, r: Run) {
  return [
    'You are one T3 child. Work only on this assignment. Do not delegate. Use the specified handoff files. Do not change settings, permissions or models.',
    ...(n.category ? ['Work category: ' + n.category + ' (role guidance only).'] : []),
    ...(n.load_skills.length
      ? ['Use the following installed skills for this assignment: ' + n.load_skills.join(', ') + '.']
      : []),
    n.prompt,
    ...(r.plan.coordinator
      ? resolveTask(r, n)
      : [
          'Report evidence and end your answer with the exact separate line OMO_T3_OK ' +
            n.id +
            ' only if you verified the task. If blocked, incomplete or failed, end with OMO_T3_FAILED ' +
            n.id +
            '.',
        ]),
  ].join('\n\n');
}
function brief(e: unknown) {
  if (!(e instanceof Refusal))
    return 'Transport or receipt uncertain. Check the T3 thread before taking further action.';
  if (e.message === 'project') return 'T3 rejected the project binding. Check the target workspace mapping.';
  if (e.message === 'model')
    return 'T3 rejected the configured model or provider. Confirm it on the assigned machine.';
  if (e.message === 'link') return 'The selected T3 environment is unavailable. Check the link.';
  return 'Rejected by T3. Check provider, permission or validation errors.';
}
function receipt(j: Job, raw: ObjectMap) {
  if (j.target?.environmentId) {
    const ref = raw.remoteChild;
    if (
      typeof raw.taskId !== 'string' ||
      !raw.taskId.startsWith('node:delegated-task:') ||
      !j.request ||
      !raw.taskId.endsWith('%3Aremote-delegate%3A' + j.request) ||
      raw.childThreadId != null ||
      !isMap(ref) ||
      ref.environmentId !== j.target.environmentId ||
      typeof ref.threadId !== 'string' ||
      !ref.threadId ||
      typeof raw.link !== 'string' ||
      !raw.link.includes('t3-thread://') ||
      (raw.childRunId != null && (typeof raw.childRunId !== 'string' || !raw.childRunId))
    )
      throw Error('Unconfirmed remote receipt');
    j.taskId = raw.taskId;
    j.childThreadId = ref.threadId;
    if (typeof raw.childRunId === 'string') j.childRunId = raw.childRunId;
    j.link = raw.link;
  } else {
    if (
      raw.remoteChild != null ||
      typeof raw.taskId !== 'string' ||
      !raw.taskId.startsWith('node:delegated-task:') ||
      typeof raw.childThreadId !== 'string' ||
      !raw.childThreadId.startsWith('thread:delegated-task:') ||
      typeof raw.childRunId !== 'string' ||
      !raw.childRunId ||
      typeof raw.link !== 'string' ||
      !raw.link.includes('t3-thread://')
    )
      throw Error('Unconfirmed T3 receipt');
    if (raw.childThreadId !== 'thread:' + raw.taskId.slice(5))
      throw Error('Mismatched task and child receipt');
    j.taskId = raw.taskId;
    j.childThreadId = raw.childThreadId;
    j.childRunId = raw.childRunId;
    j.link = raw.link;
  }
  if (raw.providerInstanceId !== 'omo_bridge' || raw.model !== j.model) throw Error('Model mismatch');
  if (['failed', 'cancelled', 'interrupted', 'completed'].includes(String(raw.status))) {
    j.state = 'running';
    j.notice = raw.status as Notice;
  } else if (['running', 'preparing', 'queued', 'starting', 'waiting'].includes(String(raw.status)))
    j.state = 'running';
  else throw Error('Unknown status');
}
function evidenceQuery(threadId: string, panel = false, target?: Target) {
  return {
    threadId,
    ...(target?.environmentId ? { environmentId: target.environmentId } : {}),
    limit: panel ? 36 : 3,
    runLimit: 1,
    view: panel ? 'activity' : 'messages',
    maxCharsPerItem: 12000,
  };
}
function reviewChild(parent: string, j: Job, record: ObjectMap, withActivity = false) {
  const t = record.thread;
  if (!isMap(t) || !Array.isArray(record.recentRuns)) throw Error('Missing T3 evidence');
  if (j.target?.projectId && t.projectId !== j.target.projectId) throw Error('Wrong project');
  let assigned = j.childRunId;
  if (j.target?.environmentId) {
    const first = record.recentRuns[0];
    if (
      !j.target.origin ||
      !isMap(t.delegatedFrom) ||
      t.delegatedFrom.threadId !== parent ||
      t.delegatedFrom.environmentId !== j.target.origin ||
      t.runCount !== 1 ||
      !isMap(first) ||
      first.ordinal !== 1 ||
      typeof first.runId !== 'string' ||
      !first.runId
    )
      throw Error('Cannot prove the original remote delegation');
    assigned ??= first.runId;
  } else if (t.parentThreadId !== parent || t.relationshipToParent !== 'subagent') {
    throw Error('Mismatched child identity or newer run');
  }
  if (
    t.threadId !== j.childThreadId ||
    t.providerInstanceId !== 'omo_bridge' ||
    t.latestRunId !== assigned ||
    !assigned
  )
    throw Error('Mismatched child identity or newer run');
  const run = record.recentRuns.find((row) => isMap(row) && row.runId === assigned);
  if (!isMap(run) || run.providerInstanceId !== 'omo_bridge' || run.model !== j.model)
    throw Error('Mismatched run');
  if (!['failed', 'interrupted', 'cancelled', 'completed'].includes(String(run.status)))
    throw Error('No terminal state confirmed');
  j.childRunId = assigned;
  j.checked = now();
  // These timestamps belong to the verified child, not to dispatch or the
  // later receipt. Discard arguments, output, user text and arbitrary labels.
  if (withActivity) {
    const eventKinds: string[] = [];
    if (Array.isArray(record.items))
      for (const item of record.items) {
        if (!isMap(item) || item.runId !== j.childRunId) continue;
        if (item.type === 'dynamic_tool') eventKinds.push(toolKind(item.title));
        else if (item.type === 'command_execution') eventKinds.push('command');
        else if (item.type === 'file_change') eventKinds.push('file');
      }
    j.execution = {
      ...(typeof run.startedAt === 'string' && stamp(run.startedAt) ? { start: run.startedAt } : {}),
      ...(typeof run.completedAt === 'string' && stamp(run.completedAt) ? { end: run.completedAt } : {}),
      ...(run.executedModel === j.model ? { model: j.model } : {}),
      ...(Array.isArray(record.items) ? { tools: eventKinds, partial: record.hasMore === true } : {}),
    };
  }
  j.reason = undefined;
  if (run.status !== 'completed') {
    j.state = run.status === 'failed' ? 'failed' : 'cancelled';
    j.reason = 'T3 ' + run.status;
    return;
  }
  if (run.executedModel !== j.model) {
    j.state = 'review';
    j.reason = 'Missing or different executed model. Check the child evidence.';
    return;
  }
  const last = Array.isArray(record.items)
    ? record.items
        .slice()
        .reverse()
        .find(
          (item: unknown) => isMap(item) && item.type === 'assistant_message' && item.runId === j.childRunId
        )
    : undefined;
  const line =
    isMap(last) && last.textTruncated !== true && typeof last.text === 'string'
      ? last.text.trim().split('\n').at(-1)?.trim()
      : '';
  if (line === 'OMO_T3_OK ' + j.id) j.state = 'completed';
  else if (line === 'OMO_T3_FAILED ' + j.id) {
    j.state = 'failed';
    j.reason = 'Child reported incomplete work.';
  } else {
    j.state = 'review';
    j.reason = 'Child finished without a verifiable final marker. Inspect the actual result.';
  }
  if (j.target && j.state !== 'review') {
    const verified =
      Array.isArray(record.items) &&
      record.items.some(
        (item) =>
          isMap(item) &&
          item.runId === j.childRunId &&
          item.status === 'completed' &&
          (item.type === 'command_execution' ||
            (item.type === 'dynamic_tool' &&
              ['read', 'eval', 'bash', 'grep', 'glob', 'test', 'lsp_diagnostics'].includes(
                String(item.title)
              )))
      );
    assess(j, String(last.text), verified);
  }
}
function amend(r: Run, d: Definition) {
  if (d.key !== r.plan.key) throw Error('Amend must keep the graph key');
  if (!same(r.plan.coordinator, d.coordinator))
    throw Error('Coordinator settings are pinned to the graph. Use a new key for different settings.');
  if (r.jobs.some((j) => busy(j) || j.state === 'unknown'))
    throw Error('Finish or reconcile active submissions first');
  const old = r.plan.nodes,
    changed = new Set(
      d.nodes
        .filter(
          (n) =>
            !same(
              old.find((m) => m.id === n.id),
              n
            )
        )
        .map((n) => n.id)
    );
  for (let n = 0; n < d.nodes.length; n++)
    for (const spec of d.nodes) if (spec.dependsOn.some((x) => changed.has(x))) changed.add(spec.id);
  const retained = new Set(d.nodes.filter((n) => !changed.has(n.id)).map((n) => n.id));
  for (const j of r.jobs) if (!retained.has(j.id)) r.history.push(j);
  r.jobs = d.nodes.map((n) =>
    retained.has(n.id)
      ? jobOf(r, n.id)
      : initial(
          n.id,
          1 + Math.max(0, ...r.history.filter((j) => j.id === n.id && j.request).map((j) => j.attempt))
        )
  );
  r.plan = d;
  r.revision++;
  r.stop = false;
}
function retry(r: Run, input: ObjectMap) {
  if (r.jobs.some((j) => busy(j) || j.state === 'unknown'))
    throw Error('Wait for pending child completions before retry');
  if ('node_ids' in input && 'node_id' in input) throw Error('Use either node_id or node_ids');
  const selected = list(
    'node_ids' in input ? input.node_ids : 'node_id' in input ? [input.node_id] : undefined,
    'node id'
  );
  if ('node_ids' in input && !selected.length)
    throw Error('Use a non-empty list or omit node_ids to retry all eligible nodes');
  const wanted = new Set(
    selected.length
      ? selected
      : r.jobs.filter((j) => j.state === 'failed' || j.state === 'cancelled').map((j) => j.id)
  );
  if (!wanted.size) throw Error('No retries available');
  for (const id of wanted) {
    const j = jobOf(r, id);
    if (j.state !== 'failed' && j.state !== 'cancelled')
      throw Error('Can only retry failed or cancelled nodes');
  }
  if (input.prompt !== undefined) {
    if (wanted.size !== 1) throw Error('Use one node with a revised prompt');
    if (r.plan.coordinator && wanted.has(gate))
      throw Error('The independent check is fixed. Use a new graph to change it.');
    r.plan.nodes.find((n) => wanted.has(n.id))!.prompt = required(input.prompt, 'prompt', 40000);
    r.revision++;
  }
  for (let pass = 0; pass < r.jobs.length; pass++)
    for (const n of r.plan.nodes)
      if (jobOf(r, n.id).state === 'skipped' && n.dependsOn.some((d) => wanted.has(d))) wanted.add(n.id);
  r.jobs = r.jobs.map((j) => {
    if (!wanted.has(j.id)) return j;
    r.history.push(j);
    return initial(j.id, j.attempt + Number(!!j.request));
  });
  r.stop = false;
}
export class Workflow {
  private working = false;
  private alerts = new Map<string, Report>();
  constructor(
    readonly journal: Journal,
    readonly host: Host
  ) {}
  observe(text: string) {
    for (const report of reports(text)) {
      this.alerts.set(report.task + '\0' + report.thread, report);
      if (this.alerts.size > 2048) this.alerts.delete(this.alerts.keys().next().value!);
    }
  }
  private notice(j: Job) {
    return this.alerts.get(j.taskId + '\0' + (j.target?.environmentId ? '' : j.childThreadId))?.status;
  }
  // If T3 created a child but the transport lost its receipt, only a terminal
  // notification with the precise persisted request ID can recover it. T3
  // still has to confirm ownership, the original run and model independently.
  private orphanNotice(j: Job) {
    if (!j.request || j.taskId || j.childThreadId || !['unknown', 'submitting'].includes(j.state)) return;
    const matches = [...this.alerts.values()].filter(
      (m) =>
        m.task.startsWith('node:delegated-task:command%3Amcp%3A') &&
        (j.target?.environmentId
          ? !m.thread && m.task.endsWith('%3Aremote-delegate%3A' + j.request)
          : m.task.endsWith('%3Adelegate-task%3A' + j.request) && m.thread === 'thread:' + m.task.slice(5))
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  private async recover(j: Job, report: Report, signal?: AbortSignal, panel = false) {
    if (j.target?.environmentId) {
      const raw = await this.host.call('task_status', { taskId: report.task }, signal);
      if (raw.taskId !== report.task || raw.status !== report.status) throw Error('Remote notice mismatch');
      const candidate: Job = { ...j, observed: now() };
      receipt(candidate, raw);
      const info = await this.host.call(
        't3_thread_read',
        evidenceQuery(candidate.childThreadId!, true, candidate.target),
        signal
      );
      reviewChild(this.host.thread, candidate, info, true);
      Object.assign(j, candidate);
      return;
    }
    const data = await this.host.call(
      't3_thread_read',
      evidenceQuery(report.thread, panel || !!j.target),
      signal
    );
    const t = data.thread;
    if (
      !isMap(t) ||
      t.runCount !== 1 ||
      typeof t.latestRunId !== 'string' ||
      !t.latestRunId ||
      typeof t.link !== 'string' ||
      !t.link.includes('t3-thread://') ||
      !Array.isArray(data.recentRuns) ||
      data.recentRuns[0]?.ordinal !== 1
    )
      throw Error('Cannot confirm a single original run. Check the T3 child before any other action.');
    const candidate: Job = {
      ...j,
      taskId: report.task,
      childThreadId: report.thread,
      childRunId: t.latestRunId,
      notice: report.status,
      observed: now(),
      link: t.link,
    };
    reviewChild(this.host.thread, candidate, data, panel || !!j.target);
    Object.assign(j, candidate);
  }
  private async confirmStop(j: Job, signal?: AbortSignal) {
    if (!j.childThreadId || !j.childRunId || j.state !== 'cancel_requested') return;
    // T3 may acknowledge a user stop before the process exits and deliberately
    // suppress the normal completion wake. Bind one bounded wait to this
    // cancelled run only. Never watch or poll a running delegate.
    try {
      const out = await this.host.call(
        't3_thread_wait',
        {
          threadId: j.childThreadId,
          runId: j.childRunId,
          timeoutMs: 5000,
          ...(j.target?.environmentId ? { environmentId: j.target.environmentId } : {}),
        },
        signal
      );
      if (out.runId !== j.childRunId || out.threadId !== j.childThreadId || out.timedOut !== false) return;
      if (out.status === 'cancelled' || out.status === 'interrupted' || out.status === 'failed') {
        j.state = out.status === 'failed' ? 'failed' : 'cancelled';
        j.checked = now();
        j.reason = 'T3 ' + out.status;
      } else if (out.status === 'completed') j.notice = 'completed';
    } catch {
      j.reason = 'Stop received. Reconcile the specific cancelled child if delivery is uncertain.';
    }
  }
  active() {
    const b = this.journal.read();
    return b.runs
      .filter((r) =>
        r.jobs.some((j) => busy(j) || j.state === 'unknown' || j.state === 'review' || j.state === 'pending')
      )
      .map((r) => ({
        run_id: r.id,
        key: r.plan.key,
        state: state(r),
        ready: runnable(r).map((n) => n.id),
        notified: r.jobs.filter((j) => busy(j) && (j.notice || this.notice(j))).map((j) => j.id),
        recoverable: r.jobs.filter((j) => this.orphanNotice(j)).map((j) => j.id),
        pending: r.jobs.filter(busy).length,
      }));
  }
  private async advance(b: Book, r: Run, signal?: AbortSignal) {
    for (const j of r.jobs) {
      if (j.state === 'submitting') {
        j.state = 'unknown';
        j.reason = brief(null);
        this.journal.write(b);
        continue;
      }
      if (!busy(j) || !j.childThreadId || (!j.childRunId && !j.target?.environmentId)) continue;
      const notice = j.notice || this.notice(j);
      if (!notice) continue;
      // A notification only permits one verification read. Child/user text alone
      // can never mark a job complete or release a dependent.
      j.notice = notice;
      j.observed = now();
      try {
        const activity = !!(r.panel || j.target);
        const info = await this.host.call(
          't3_thread_read',
          evidenceQuery(j.childThreadId, activity, j.target),
          signal
        );
        reviewChild(this.host.thread, j, info, activity);
      } catch {
        j.state = 'unknown';
        j.reason = 'Completion could not be verified. Reconcile the known receipt; never re-submit it.';
      }
      this.journal.write(b);
    }
    repair(r);
    propagate(r);
    this.journal.write(b);
    if (r.stop || signal?.aborted || r.jobs.some((j) => j.state === 'unknown')) return;
    const room = r.plan.parallelism - r.jobs.filter(busy).length;
    const ready = runnable(r);
    if (!ready.length || room <= 0) return;
    if (this.host.model && this.host.model !== r.inheritedModel)
      throw Error('The parent model changed. Restore the graph model before starting another wave.');
    let wave = ready.slice(0, room);
    if (r.plan.coordinator) {
      const p = this.host.policy?.() ?? policy();
      if (fingerprint(p) !== r.routingDigest)
        throw Error('Coordinator policy changed. Restore the original policy before continuing this graph.');
      const { assignments, unavailable } = await allocate(this.host, r, p, ready, room, signal);
      for (const id of unavailable) {
        const j = jobOf(r, id);
        j.state = 'failed';
        j.reason = 'No eligible machine is reachable and available. Nothing was submitted.';
      }
      propagate(r);
      for (const a of assignments) jobOf(r, a.spec.id).target = a.target;
      wave = assignments.map((a) => a.spec);
      if (!wave.length || signal?.aborted) {
        this.journal.write(b);
        return;
      }
    }
    const prompts = wave.map((n) => childTask(n, r));
    for (const n of wave) {
      const j = jobOf(r, n.id);
      j.state = 'submitting';
      j.started = now();
      j.request = requestId(r, j);
      j.model = j.target?.model ?? n.model ?? r.inheritedModel;
      if (n.baseCommit) j.expectedBase = n.baseCommit;
      if (n.resultType) j.resultType = n.resultType;
    }
    this.journal.write(b);
    const dispatched = await Promise.allSettled(
      wave.map(async (n, i) => {
        const j = jobOf(r, n.id);
        try {
          if (signal?.aborted) {
            j.state = 'cancelled';
            return;
          }
          const raw = await this.host.call(
            'delegate_task',
            {
              clientRequestId: j.request,
              mode: 'async',
              title: n.title,
              role: n.role,
              task: prompts[i],
              isolation: n.isolation,
              target: {
                providerInstanceId: 'omo_bridge',
                model: j.model,
                ...(j.target?.environmentId ? { environmentId: j.target.environmentId } : {}),
                ...(j.target?.projectId ? { projectId: j.target.projectId } : {}),
              },
            },
            signal
          );
          if (
            [...r.jobs, ...r.history].some(
              (other) =>
                other !== j &&
                other.taskId &&
                (other.taskId === raw.taskId ||
                  other.childThreadId ===
                    (isMap(raw.remoteChild) ? raw.remoteChild.threadId : raw.childThreadId))
            )
          )
            throw Error('Duplicate receipt');
          receipt(j, raw);
        } catch (e) {
          j.state = e instanceof Refusal ? 'failed' : 'unknown';
          j.reason = brief(e);
          if (e instanceof Refusal) {
            this.host.caps = undefined;
            b.caps = undefined;
          }
        } finally {
          this.journal.write(b);
        }
      })
    );
    const error = dispatched.find((entry) => entry.status === 'rejected');
    if (error?.status === 'rejected') throw error.reason;
    propagate(r);
    this.journal.write(b);
  }
  private async ensure(b: Book, signal?: AbortSignal) {
    const cap =
      this.host.caps ??
      b.caps ??
      readCapabilities(await this.host.call('orchestrator_capabilities', {}, signal), this.host.thread);
    this.host.caps = b.caps = cap;
    return this.host.model ?? cap.model;
  }
  private validateSkills(d: Definition) {
    if (!this.host.skills) return;
    for (const n of d.nodes)
      for (const skill of n.load_skills)
        if (!this.host.skills.has(skill)) throw Error('Skill not loaded by the host: ' + skill);
  }
  async execute(input: ObjectMap, signal?: AbortSignal): Promise<ObjectMap> {
    if (this.working) throw Error('A graph action is already in progress. Wait for its receipt.');
    this.working = true;
    try {
      const action = required(input.action, 'action');
      let created: string | undefined;
      if (!Object.hasOwn(allowed, action)) throw Error('Unsupported action. Use ' + actions.join(', '));
      fields(input, ['action', ...allowed[action]]);
      if ('panel' in input && typeof input.panel !== 'boolean') throw Error('panel must be a boolean');
      if (action === 'plan') {
        const plan = compile(definition(input.definition));
        this.validateSkills(plan);
        const p = plan.coordinator ? (this.host.policy?.() ?? policy()) : policy();
        if (plan.coordinator) checkBindings(plan, p);
        return preview(plan, p, this.host.model ?? 'parent');
      }
      const b = this.journal.read();
      if (b.thread !== this.host.thread) throw Error('Wrong T3 parent');
      if (action === 'overview') return this.journal.overview?.() ?? { runs: [], skipped: 0 };
      if (action === 'list')
        return {
          runs: b.runs.map((r) => ({
            run_id: r.id,
            key: r.plan.key,
            status: state(r),
            total: r.jobs.length,
          })),
          saved: b.saved.map((d) => d.alias ?? d.key),
        };
      if (action === 'save') {
        const d: Saved = definition(input.definition);
        compile(d);
        const alias = input.name === undefined ? d.key : name(input.name, 'saved name');
        if (alias !== d.key) d.alias = alias;
        const existing = b.saved.find((x) => (x.alias ?? x.key) === alias);
        if (existing && !same(d, existing))
          throw Error('Saved name already exists. Supply a different name.');
        if (!existing) {
          b.saved.push(d);
          this.journal.write(b);
        }
        return { saved: alias, key: d.key, count: d.nodes.length, submitted: false };
      }
      if (action === 'load' || action === 'run_saved') {
        const alias = name(input.name, 'saved name');
        const saved = b.saved.find((x) => (x.alias ?? x.key) === alias);
        if (!saved) throw Error('Saved graph not found in this T3 thread');
        if (action === 'load' && input.key === undefined)
          return { definition: template(saved), submitted: false };
        const key = name(input.key, 'new run key');
        // Use the first launch timestamp on a repeated key, even after midnight.
        const when = b.runs.find((r) => r.plan.key === key)?.created ?? now();
        const restored = renderTemplate(saved, key, when);
        if (action === 'load') return { definition: restored, submitted: false };
        created = when;
        input = { ...input, definition: restored };
      }
      if (action === 'start' || action === 'run_saved') {
        const d = compile(definition(input.definition));
        if (
          this.host.coordinatorRequested !== undefined &&
          this.host.coordinatorRequested !== !!d.coordinator
        )
          throw Error(
            'Coordinator graphs require a matching coordinator request and verification condition.'
          );
        const prev = b.runs.find((r) => r.plan.key === d.key);
        if (prev) {
          if (!same(d, prev.plan)) throw Error('Graph key conflict. Use amend or choose a new key.');
          if (typeof input.panel === 'boolean' && !!prev.panel !== input.panel) {
            prev.panel = input.panel;
            this.journal.write(b);
          }
          return { ...view(prev), reused: true };
        }
        this.validateSkills(d);
        const inheritedModel = await this.ensure(b, signal);
        const p = d.coordinator ? (this.host.policy?.() ?? policy()) : undefined;
        if (p) preflight(d, p, inheritedModel, b.caps?.models);
        const r: Run = {
          id: 'dag_' + randomUUID(),
          plan: d,
          jobs: d.nodes.map((n) => initial(n.id)),
          history: [],
          revision: 1,
          created: created ?? now(),
          stop: false,
          inheritedModel,
          ...(p ? { routingDigest: fingerprint(p) } : {}),
          ...(input.panel === true ? { panel: true } : {}),
        };
        b.runs.push(r);
        this.journal.write(b);
        await this.advance(b, r, signal);
        return view(r);
      }
      const r = b.runs.find((r) => r.id === input.run_id || r.plan.key === input.run_id);
      if (!r) throw Error('Unknown run_id. Use list for this parent.');
      switch (action) {
        case 'panel': {
          const show = input.panel !== false;
          if (show !== !!r.panel) {
            r.panel = show;
            this.journal.write(b);
          }
          return { ...view(r), panel_enabled: show };
        }
        case 'attach':
          return {
            ...view(r),
            definition: submitted(r.plan),
            history: r.history.map(({ id, state, attempt, link }) => ({ id, state, attempt, link })),
            recoverable: r.jobs.filter((j) => this.orphanNotice(j)).map((j) => j.id),
            unprocessed: r.jobs.filter((j) => busy(j) && (j.notice || this.notice(j))).map((j) => j.id),
          };
        case 'snapshot':
        case 'wait':
          return {
            ...view(r),
            unprocessed: r.jobs.filter((j) => busy(j) && (j.notice || this.notice(j))).map((j) => j.id),
          };
        case 'advance':
          break;
        case 'retry':
          retry(r, input);
          break;
        case 'amend': {
          const d = compile(definition(input.definition));
          this.validateSkills(d);
          if (d.coordinator) preflight(d, this.host.policy?.() ?? policy(), r.inheritedModel, b.caps?.models);
          amend(r, d);
          break;
        }
        case 'review': {
          const j = jobOf(r, name(input.node_id, 'node id'));
          if (j.state !== 'review' || !j.checked)
            throw Error('Only a confirmed terminal result may be reviewed');
          if (input.outcome !== 'completed' && input.outcome !== 'failed')
            throw Error('Choose completed or failed based on evidence');
          if (r.plan.coordinator && input.outcome === 'completed')
            throw Error(
              'A coordinator requires verified tool evidence. Mark the result failed and retry if appropriate.'
            );
          required(input.evidence, 'evidence', 3000);
          if (r.plan.coordinator) j.evidence = required(input.evidence, 'evidence', 1000);
          j.state = input.outcome;
          j.reason = 'Parent review, evidence digest ' + hash(String(input.evidence)).slice(0, 16);
          propagate(r);
          this.journal.write(b);
          return view(r);
        }
        case 'reconcile': {
          const j = jobOf(r, name(input.node_id, 'node id'));
          const report = this.orphanNotice(j);
          if (report) {
            await this.recover(j, report, signal, r.panel);
            repair(r);
            propagate(r);
            this.journal.write(b);
            return view(r);
          }
          if (
            !j.childThreadId ||
            (!j.childRunId && !j.target?.environmentId) ||
            !(j.state === 'cancel_requested' || (j.state === 'unknown' && (j.notice || this.notice(j))))
          )
            throw Error(
              'Need a known child and its completion or stop notice. Do not replay an uncertain submission.'
            );
          const data = await this.host.call(
            't3_thread_read',
            evidenceQuery(j.childThreadId, r.panel || !!j.target, j.target),
            signal
          );
          reviewChild(this.host.thread, j, data, r.panel || !!j.target);
          repair(r);
          propagate(r);
          this.journal.write(b);
          return view(r);
        }
        case 'cancel': {
          const jobs = 'node_id' in input ? [jobOf(r, name(input.node_id, 'node id'))] : r.jobs;
          const reason = input.reason ? required(input.reason, 'reason', 500) : 'Stop this T3 workflow node';
          if (!jobs.some((j) => busy(j) || j.state === 'pending')) return view(r);
          if (!input.node_id) r.stop = true;
          for (const j of jobs) if (j.state === 'pending') j.state = 'cancelled';
          propagate(r);
          this.journal.write(b);
          for (const j of jobs) {
            if (j.state !== 'running' || !j.taskId || j.notice || this.notice(j)) continue;
            const key = 'stop-' + j.request;
            j.state = 'cancel_requested';
            this.journal.write(b);
            try {
              const reply = await this.host.call(
                'task_cancel',
                { clientRequestId: key, taskId: j.taskId, reason },
                signal
              );
              if (reply.taskId !== j.taskId) throw Error('Mismatched stop receipt');
              if (reply.status === 'cancelled' || reply.status === 'interrupted') j.state = 'cancelled';
              else if (reply.status === 'failed') j.state = 'failed';
              else if (reply.status === 'completed') j.notice = 'completed';
              else if (reply.status !== 'cancel_requested') throw Error('Unknown cancellation status');
            } catch {
              j.reason = 'Cancellation is unconfirmed. Await the T3 result.';
            }
            this.journal.write(b);
          }
          await Promise.all(jobs.map((j) => this.confirmStop(j, signal)));
          if (jobs.some((j) => busy(j) && (j.notice || this.notice(j))) && r.stop)
            await this.advance(b, r, signal);
          propagate(r);
          this.journal.write(b);
          return view(r);
        }
        case 'send': {
          const j = jobOf(r, name(input.node_id, 'node id'));
          if (j.state !== 'running' || !j.childThreadId || j.notice || this.notice(j))
            throw Error('Only an active node can be steered. Create a new task for new work.');
          const message = required(input.message, 'message', 8000);
          if (j.target?.environmentId && !j.childRunId) {
            const info = await this.host.call(
              't3_thread_read',
              { environmentId: j.target.environmentId, threadId: j.childThreadId, limit: 1, runLimit: 1 },
              signal
            );
            const t = info.thread,
              first = Array.isArray(info.recentRuns) ? info.recentRuns[0] : undefined;
            if (
              !isMap(t) ||
              t.threadId !== j.childThreadId ||
              !isMap(t.delegatedFrom) ||
              !j.target.origin ||
              t.delegatedFrom.environmentId !== j.target.origin ||
              t.delegatedFrom.threadId !== this.host.thread ||
              t.runCount !== 1 ||
              !isMap(first) ||
              first.ordinal !== 1 ||
              typeof first.runId !== 'string' ||
              first.runId !== t.activeRunId ||
              first.model !== j.model ||
              first.providerInstanceId !== 'omo_bridge' ||
              (j.target.projectId && t.projectId !== j.target.projectId)
            )
              throw Error('Cannot verify the original active remote assignment.');
            j.childRunId = first.runId;
            this.journal.write(b);
          }
          const response = await this.host.call(
            't3_thread_send',
            {
              threadId: j.childThreadId,
              ...(j.target?.environmentId ? { environmentId: j.target.environmentId } : {}),
              mode: 'steer',
              message,
              clientRequestId: 'steer-' + hash(j.request + message).slice(0, 40),
            },
            signal
          );
          if (
            response.delivery !== 'steered' ||
            response.threadId !== j.childThreadId ||
            response.runId !== j.childRunId
          )
            throw Error('Steer was not confirmed on the assigned run. Do not replay.');
          return { run_id: r.id, node_id: j.id, delivery: response.delivery, link: j.link };
        }
        default:
          throw Error(
            'Unsupported action. Use start, advance, snapshot, list, cancel, retry, amend, attach, send, review, reconcile, save, load or run_saved.'
          );
      }
      await this.ensure(b, signal);
      await this.advance(b, r, signal);
      return view(r);
    } finally {
      this.working = false;
    }
  }
}
