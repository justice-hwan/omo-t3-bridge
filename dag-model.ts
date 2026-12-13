import type { Journal } from './workflow';

// Keep the projection separate from scheduling and task ownership. No prompt,
// tool arguments/results, assistant text or URL is part of the display model.
type Run = ReturnType<Journal['read']>['runs'][number];
type Job = Run['jobs'][number];
export type Evidence = {
  start?: string;
  end?: string;
  model?: string;
  tools?: string[];
  partial?: boolean;
};
export type EvidenceMap = ReadonlyMap<string, Evidence>;
export type Step = {
  id: string;
  title: string;
  deps: string[];
  role?: string;
  device?: string;
  workspace?: string;
  state: Job['state'] | 'paused' | 'blocked' | 'scheduled';
  attempt: number;
  requested?: string;
  dispatched?: number;
  checked?: number;
  start?: number;
  end?: number;
  model?: string;
  tools?: string[];
  partial?: boolean;
  past: { attempt: number; state: string; duration?: number }[];
};
export type Board = {
  source: 'T3' | 'OmO';
  name: string;
  key: string;
  at: number;
  created: number;
  capacity?: number;
  revision: number;
  status?: string;
  steps: Step[];
};
export function stamp(value?: string) {
  const t = Date.parse(value ?? '');
  return Number.isFinite(t) && t > 0 ? t : undefined;
}
export function interval(start?: number, end?: number) {
  return start !== undefined && end !== undefined && end >= start ? end - start : undefined;
}
export function safeText(s: string, limit = 80) {
  return Array.from(s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ').trim())
    .slice(0, limit)
    .join('');
}
const toolKinds = new Set([
  'apply_patch',
  'bash',
  'eval',
  'read',
  'write',
  'edit',
  'grep',
  'glob',
  'todo',
  'lsp_diagnostics',
  'lsp_find_references',
  'lsp_goto_definition',
  'lsp_symbols',
  'ast_grep_search',
  'test',
  'command',
  'file',
]);
export const toolKind = (v: unknown) => (typeof v === 'string' && toolKinds.has(v) ? v : 'other');

export function fromRun(r: Run, at = Date.now(), records: EvidenceMap = new Map()): Board {
  const jobs = new Map(r.jobs.map((j) => [j.id, j]));
  const byRun = (j: Job): Evidence | undefined =>
    j.childRunId ? (records.get(j.childRunId) ?? j.execution) : undefined;
  return {
    source: 'T3',
    name: safeText(r.plan.name),
    key: safeText(r.plan.key, 96),
    at,
    created: stamp(r.created) ?? at,
    capacity: r.plan.parallelism,
    revision: r.revision,
    steps: r.plan.nodes.map((n) => {
      const job = jobs.get(n.id);
      if (!job) throw Error('Missing job');
      const ev = byRun(job);
      return {
        id: n.id,
        title: safeText(n.title, 60),
        deps: [...n.dependsOn],
        role: n.role,
        ...(job.target ? { device: safeText(job.target.device) } : {}),
        ...(job.target?.workspace || n.workspace
          ? { workspace: safeText(job.target?.workspace ?? n.workspace!) }
          : {}),
        state: job.state,
        attempt: job.attempt,
        requested: job.model ?? n.model ?? r.inheritedModel,
        dispatched: stamp(job.started),
        checked: stamp(job.checked),
        start: stamp(ev?.start),
        end: stamp(ev?.end),
        model: ev?.model,
        tools: ev?.tools?.map(toolKind),
        partial: ev?.partial,
        past: r.history
          .filter((h) => h.id === n.id && h.request)
          .map((h) => {
            const prev = byRun(h);
            return {
              attempt: h.attempt,
              state: h.state,
              duration: interval(stamp(prev?.start), stamp(prev?.end)),
            };
          }),
      };
    }),
  };
}

export const active = (s: Step) =>
  ['submitting', 'running', 'cancel_requested', 'scheduled'].includes(s.state);
export const done = (s: Step) => ['completed', 'failed', 'cancelled', 'skipped'].includes(s.state);
export const labels: Record<Step['state'], string> = {
  pending: '대기',
  scheduled: '배정 중',
  blocked: '선행 대기',
  submitting: '요청 중',
  running: '실행 중',
  completed: '완료',
  failed: '실패',
  review: '검토 필요',
  unknown: '확인 필요',
  cancelled: '취소됨',
  cancel_requested: '중지 요청',
  skipped: '건너뜀',
  paused: '일시 정지',
};
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function preferred(a: string[], b: string[]) {
  if (a.length !== b.length) return a.length > b.length;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return compare(a[i], b[i]) < 0;
  return false;
}
// Levels are dependency depth, never a barrier between adjacent waves.
// Count each reachable successor once, even at a diamond-shaped join.
export function analyze(b: Board) {
  const steps = b.steps;
  const byId = new Map(steps.map((j) => [j.id, j]));
  if (!byId.size || byId.size > 256 || byId.size !== steps.length) throw Error('Invalid number of nodes');
  const out = new Map(steps.map((j) => [j.id, [] as string[]]));
  let edges = 0;
  for (const n of steps) {
    if (!n.id || n.deps.length !== new Set(n.deps).size || !Object.hasOwn(labels, n.state))
      throw Error('Invalid node');
    for (const d of n.deps) {
      const children = out.get(d);
      if (!children) throw Error('Unknown prerequisite');
      children.push(n.id);
      edges++;
    }
  }
  const levels: Step[][] = [];
  const depth = new Map<string, number>();
  while (depth.size < steps.length) {
    const group = steps.filter((n) => !depth.has(n.id) && n.deps.every((d) => depth.has(d)));
    if (!group.length) throw Error('Invalid cycle');
    group.forEach((n) => depth.set(n.id, levels.length));
    levels.push(group);
  }
  const descendants = new Map<string, Set<string>>();
  const tails = new Map<string, string[]>();
  const blockedBy = new Map<string, string[]>();
  const waitingOn = new Map<string, number>();
  let critical: string[] = [];
  for (const n of levels.flat().reverse()) {
    const all = new Set<string>();
    let tail: string[] = [];
    for (const d of out.get(n.id)!) {
      const path = tails.get(d)!;
      if (preferred(path, tail)) tail = path;
      all.add(d);
      for (const id of descendants.get(d)!) all.add(id);
    }
    const chain = [n.id, ...tail];
    if (preferred(chain, critical)) critical = chain;
    tails.set(n.id, chain);
    descendants.set(n.id, all);
    const missing = n.deps.filter((id) => byId.get(id)!.state !== 'completed');
    blockedBy.set(n.id, missing);
    if (n.state === 'pending' || n.state === 'blocked')
      for (const id of missing) waitingOn.set(id, (waitingOn.get(id) ?? 0) + 1);
  }
  const impact = steps
    .map((n) => ({ id: n.id, count: descendants.get(n.id)!.size }))
    .filter((n) => n.count > 0)
    .sort((a, z) => z.count - a.count || compare(a.id, z.id));
  const successful = steps.filter((n) => n.state === 'completed').length;
  const failed = steps.filter((n) => n.state === 'failed').length;
  const running = steps.filter(active).length;
  const pending = steps.filter((n) => n.state === 'pending' || n.state === 'blocked');
  const ready = pending.filter((n) => !blockedBy.get(n.id)!.length);
  const needsReview = steps.filter((n) => n.state === 'unknown' || n.state === 'review').length;
  const finished = steps.every(done);
  const elapsedEnds = steps.map((n) => n.checked ?? n.end).filter((x): x is number => x !== undefined);
  const end = finished ? Math.max(b.created, ...elapsedEnds) : b.at;
  // Use half-open T3 intervals. A job ending at t and another beginning
  // at t did not overlap. Omit invalid intervals instead of using dispatch.
  const events = steps
    .flatMap((n) =>
      n.start && n.end && n.end > n.start
        ? [
            { at: n.start, d: 1 },
            { at: n.end, d: -1 },
          ]
        : []
    )
    .sort((x, y) => x.at - y.at || x.d - y.d);
  let peak = 0,
    count = 0,
    overlapping = 0,
    last = b.created;
  for (const ev of events) {
    if (count >= 2) overlapping += ev.at - last;
    count += ev.d;
    peak = Math.max(peak, count);
    last = ev.at;
  }
  const measured = events.length / 2;
  const allMeasured = measured > 0 && measured === steps.filter((n) => n.dispatched || n.start).length;
  const knownDuration = !finished || elapsedEnds.length > 0;
  const timings = steps
    .flatMap((n) => {
      const ms = interval(n.start, n.end);
      return ms !== undefined ? [{ id: n.id, ms }] : [];
    })
    .sort((x, y) => y.ms - x.ms);
  const retries = steps.reduce((sum, n) => sum + n.past.length, 0);
  const state = needsReview
    ? '확인 필요'
    : successful === steps.length
      ? '완료'
      : running
        ? '실행 중'
        : failed
          ? '실패'
          : finished
            ? '중단'
            : steps.some((n) => n.state === 'paused')
              ? '일시 정지'
              : '대기';
  return {
    steps,
    byId,
    depth,
    levels,
    edges,
    out,
    critical,
    descendants,
    impact,
    blockedBy,
    waitingOn,
    successful,
    failed,
    running,
    ready,
    pending,
    needsReview,
    finished,
    end,
    timings,
    retries,
    state,
    knownDuration,
    peak,
    overlapping,
    measured,
    allMeasured,
  };
}
export type Analysis = ReturnType<typeof analyze>;
