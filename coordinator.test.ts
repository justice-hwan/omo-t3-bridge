import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiskJournal, emptyBook, Workflow, definition, reports, type Host, type ObjectMap } from './workflow';
import { policy, loadPolicy, compile, gate } from './coordinator';
import { DelegationWake } from './bridge';
import { fromRun } from './dag-model';

const roleModels = {
  implementation: 'fixture/code',
  test: 'fixture/fast',
  review: 'fixture/check',
  research: 'fixture/fast',
};
const cfg = {
  machines: {
    local: { slots: 2, projects: { app: 'project-app' } },
    unix: { environmentId: 'origin-b', slots: 1, projects: { svc: 'project-svc', scratch: 'test-sandbox' } },
    mac: { environmentId: 'origin-c', slots: 2, projects: { scratch: 'mac-sandbox' } },
  },
  roleModels,
  useRoleModels: true,
};
const coordinator = { project: 'inventory', verify: 'Independently check the inventory checksum.' };
const a = { id: 'a', role: 'implementation', prompt: 'Create a', writes: ['a.txt'] };
const b = { id: 'b', role: 'test', prompt: 'Check b' };
const c = { id: 'c', role: 'test', prompt: 'Inspect a', dependsOn: ['a'] };
const d = { key: 'example', coordinator, nodes: [a, b, c] };
const advance = { action: 'advance', run_id: 'example' };
const start = (definition: unknown) => ({ action: 'start', definition });
const thread = 'parent',
  model = 'fixture/code';
const remote = {
  ...d,
  coordinator: { ...coordinator, devices: ['local', 'unix', 'mac'] },
  nodes: [{ ...b, device: 'unix', workspace: 'svc' }],
};
function fixture() {
  let book = emptyBook(thread);
  const journal = {
    read: () => structuredClone(book),
    write: (x: typeof book) => {
      x.rev++;
      book = structuredClone(x);
    },
  };
  const called: { tool: string; input: ObjectMap }[] = [];
  const records: any[] = [],
    receipts: any[] = [],
    notices: string[] = [];
  const host: Host = {
    thread,
    model,
    policy: () => policy(cfg),
    call: async (tool, input) => {
      called.push({ tool, input });
      if (tool === 'orchestrator_capabilities')
        return {
          parentThreadId: thread,
          inheritedProviderInstanceId: 'omo_bridge',
          inheritedModel: model,
          features: { appOwnedSubagents: true },
          providers: [
            {
              providerInstanceId: 'omo_bridge',
              models: [...new Set(Object.values(roleModels))].map((id) => ({ id })),
            },
          ],
        };
      if (tool === 't3_environment_links')
        return {
          environmentId: 'origin-a',
          links: ['origin-b', 'origin-c'].map((environmentId) => ({
            environmentId,
            status: 'reachable',
            access: 'auto',
          })),
        };
      if (tool === 't3_environment_read')
        return {
          environmentId: input.environmentId ?? 'origin-a',
          machine: { pressure: { cpu: 'none' }, cpuUsedPercent: input.environmentId === 'origin-b' ? 5 : 65 },
        };
      if (tool === 'delegate_task') {
        const target = input.target as ObjectMap;
        const i = records.length,
          id = String(input.task).split('OMO_T3_OK ').at(-1)!.split(' ')[0];
        const env = target.environmentId;
        const suffix =
          'delegated-task:command%3Amcp%3Afixture%3A' +
          (env ? 'remote-delegate' : 'delegate-task') +
          '%3A' +
          input.clientRequestId;
        const taskId = 'node:' + suffix;
        const child = env ? 'sample-thread-' + i : 'thread:' + suffix;
        const runId = 'sample-run-' + i;
        const ref = env
          ? { remoteChild: { environmentId: env, threadId: child }, childThreadId: null, childRunId: null }
          : { childThreadId: child, childRunId: runId };
        const receipt = {
          taskId,
          ...ref,
          status: 'starting',
          providerInstanceId: 'omo_bridge',
          model: target.model,
          link: '[job](t3-thread://fixture/' + i + ')',
        };
        const identity = env
          ? { delegatedFrom: { threadId: thread, environmentId: 'origin-a' } }
          : { parentThreadId: thread, relationshipToParent: 'subagent' };
        records.push({
          thread: {
            threadId: child,
            ...identity,
            runCount: 1,
            providerInstanceId: 'omo_bridge',
            latestRunId: runId,
            projectId: target.projectId,
          },
          recentRuns: [
            {
              ordinal: 1,
              runId,
              status: 'completed',
              providerInstanceId: 'omo_bridge',
              model: target.model,
              executedModel: target.model,
            },
          ],
          items: [
            { runId, type: 'dynamic_tool', status: 'completed', title: 'read' },
            {
              type: 'assistant_message',
              runId,
              text: 'OMO_T3_EVIDENCE verified ' + id + '\nOMO_T3_OK ' + id,
            },
          ],
        });
        notices.push(
          'Delegated task ' +
            taskId +
            ' (job)' +
            (env ? '' : ' in child thread ' + child) +
            ' [completed]:\nfinished'
        );
        receipts.push(receipt);
        return receipt;
      }
      if (tool === 't3_thread_read') return records.find((r) => r.thread.threadId === input.threadId);
      if (tool === 'task_status')
        return { ...receipts.find((r) => r.taskId === input.taskId), status: 'completed' };
      if (tool === 'task_cancel') return { taskId: input.taskId, status: 'cancelled' };
      if (tool === 't3_thread_send')
        return {
          delivery: 'steered',
          runId: records.find((r) => r.thread.threadId === input.threadId).thread.latestRunId,
          threadId: input.threadId,
        };
      throw Error('Unexpected ' + tool);
    },
  };
  const e = new Workflow(journal, host);
  const wake = async (...ix: number[]) => {
    for (const i of ix) e.observe(notices[i]);
    return e.execute(advance);
  };
  return {
    journal,
    host,
    e,
    wake,
    records,
    receipts,
    notices,
    requests: (tool = 'delegate_task') => called.filter((x) => x.tool === tool).map((x) => x.input),
    get run() {
      return book.runs[0];
    },
  };
}
function rejectReview(r: any, id = 'a') {
  r.items.at(-1).text = 'OMO_T3_EVIDENCE total off by one\nOMO_T3_REWORK ' + id + '\nOMO_T3_FAILED ' + gate;
}
test('plan is pure, appends a reviewer once, validates ownership, and keeps vanilla graphs intact', async () => {
  const f = fixture();
  const out = await f.e.execute({ action: 'plan', definition: d });
  expect(out.levels).toEqual([['a', 'b'], ['c'], [gate]]);
  expect(out.parallelism).toBe(4);
  expect((out.nodes as any[]).map((n) => n.model)).toEqual([
    'fixture/code',
    'fixture/fast',
    'fixture/fast',
    'fixture/check',
  ]);
  expect(f.requests('orchestrator_capabilities')).toHaveLength(0);
  expect(f.journal.read().rev).toBe(0);
  expect(definition({ key: 'plain', nodes: [{ id: 'simple', prompt: 'check' }] }).parallelism).toBe(12);
  for (const invalid of [
    { ...d, nodes: [a, { ...b, writes: ['A.txt'] }] },
    {
      ...d,
      nodes: [
        { ...a, writes: ['src'] },
        { ...b, writes: ['src/lib.ts'] },
      ],
    },
    { ...d, nodes: [{ ...a, writes: ['../private'] }] },
    { ...d, nodes: [{ ...b, id: gate }] },
    { ...d, nodes: [{ ...b, device: 'unix' }] },
    { ...d, nodes: [{ ...b, environmentId: 'elsewhere' }] },
    { ...d, coordinator: { ...coordinator, maxRework: 2 } },
    { ...d, coordinator: { ...coordinator, roleModels: 'yes' } },
    { ...remote, nodes: [{ ...a, device: 'auto' }] },
    { ...remote, nodes: [{ ...b, device: 'unix', isolation: 'worktree' }] },
    { key: 'ordinary', nodes: [a] },
  ])
    expect(() => compile(definition(invalid))).toThrow();
});
test('one receipt per task, tool-backed summaries, independent final review and no second reviewer on attach', async () => {
  const f = fixture();
  await f.e.execute(start(d));
  expect(f.requests().map((x) => (x.target as any).model)).toEqual(['fixture/code', 'fixture/fast']);
  await f.wake(0);
  expect(String(f.requests()[2].task)).toContain('verified a');
  await f.wake(1, 2);
  expect(f.requests()[3].role).toBe('review');
  expect(String(f.requests()[3].task)).toContain('verified b');
  expect((await f.wake(3)).status).toBe('completed');
  const attached = await f.e.execute({ ...advance, action: 'attach' });
  expect(attached.definition).toEqual(definition(d));
  expect((await f.e.execute(start(attached.definition))).reused).toBeTrue();
  expect(f.requests()).toHaveLength(4);
  expect(f.requests('orchestrator_capabilities')).toHaveLength(1);
});
test('model selection is explicit and pinned. No silent replacement on missing model or changed policy', async () => {
  const f = fixture();
  f.host.policy = () => policy({ ...cfg, roleModels: { review: 'fixture/unavailable' } });
  await expect(f.e.execute(start(d))).rejects.toThrow('not confirmed');
  expect(f.requests()).toHaveLength(0);
  const fixed = { ...d, coordinator: { ...coordinator, roleModels: false } };
  await f.e.execute(start(fixed));
  expect(f.requests().every((r) => (r.target as any).model === model)).toBeTrue();
  f.host.policy = () => policy(cfg);
  await expect(f.wake(0, 1)).rejects.toThrow('policy changed');
  expect(f.requests()).toHaveLength(2);
});
test('verified remote result is tied to both environments, project, parent, run and model', async () => {
  const f = fixture();
  await f.e.execute(start(remote));
  expect(f.requests()[0].target).toEqual({
    providerInstanceId: 'omo_bridge',
    model: 'fixture/fast',
    environmentId: 'origin-b',
    projectId: 'project-svc',
  });
  expect(f.run.jobs[0].childRunId).toBeUndefined();
  await f.e.execute(advance);
  expect(f.requests('t3_thread_read')).toHaveLength(0);
  await f.wake(0, 0);
  expect(f.requests('t3_thread_read')[0].environmentId).toBe('origin-b');
  expect(f.run.jobs[0].childRunId).toBe('sample-run-0');
  expect(f.requests()[1].target).toEqual({ providerInstanceId: 'omo_bridge', model: 'fixture/check' });
  expect((await f.wake(1)).status).toBe('completed');
  const board = fromRun(f.run);
  expect(board.steps[0].device).toBe('unix');
  expect(JSON.stringify(board)).not.toContain('origin-b');
  expect(JSON.stringify(board)).not.toContain('verified b');
});
test('wrong project, cross-environment result, unrelated sender or later run never unlock the graph', async () => {
  for (const tamper of [
    (t: any) => (t.delegatedFrom.threadId = 'other'),
    (t: any) => (t.delegatedFrom.environmentId = 'elsewhere'),
    (t: any) => (t.projectId = 'other-project'),
    (t: any) => (t.runCount = 2),
    (t: any) => (t.latestRunId = 'new-run'),
  ]) {
    const f = fixture();
    await f.e.execute(start(remote));
    tamper(f.records[0].thread);
    expect((await f.wake(0)).status).toBe('needs_review');
    expect(f.run.jobs[0].state).toBe('unknown');
    await expect(f.e.execute({ ...advance, action: 'retry' })).rejects.toThrow();
    expect(f.requests()).toHaveLength(1);
  }
});
test('auto spread balances slots, holds back saturated workers and never falls back from pinned machine', async () => {
  const f = fixture();
  const plan = {
    ...remote,
    coordinator: { ...remote.coordinator, devices: ['unix', 'mac'] },
    nodes: [1, 2, 3, 4].map((x) => ({ ...b, id: 'x' + x, device: 'auto' })),
  };
  await f.e.execute(start(plan));
  expect(f.requests().map((t) => (t.target as any).environmentId)).toEqual([
    'origin-b',
    'origin-c',
    'origin-c',
  ]);
  await f.wake(0);
  expect((f.requests()[3].target as any).environmentId).toBe('origin-b');
  const g = fixture();
  const real = g.host.call;
  g.host.call = (tool, args) =>
    tool === 't3_environment_read'
      ? Promise.resolve({ environmentId: args.environmentId, machine: { pressure: { cpu: 'severe' } } })
      : real(tool, args);
  expect((await g.e.execute(start(remote))).status).toBe('failed');
  expect(g.requests()).toHaveLength(0);
  const h = fixture();
  h.host.policy = () => policy();
  await expect(h.e.execute(start(remote))).rejects.toThrow('Unconfigured device');
  expect(h.requests()).toHaveLength(0);
});
test('remote cancellation and explicit steering stay on the original remote run', async () => {
  const f = fixture();
  await f.e.execute(start(remote));
  f.records[0].thread.activeRunId = 'sample-run-0';
  await f.e.execute({ ...advance, action: 'send', node_id: 'b', message: 'Only inspect the fixture.' });
  expect(f.requests('t3_thread_send')[0].environmentId).toBe('origin-b');
  await f.e.execute({ ...advance, action: 'cancel' });
  expect(f.requests('task_cancel')[0].taskId).toBe(f.receipts[0].taskId);
  expect(f.run.jobs[0].state).toBe('cancelled');
});
test('lost remote receipt uses exact terminal wake and never resubmits', async () => {
  const f = fixture(),
    call = f.host.call;
  f.host.call = async (tool, args) => {
    const raw = await call(tool, args);
    if (tool === 'delegate_task') throw Error('transport lost');
    return raw;
  };
  expect((await f.e.execute(start(remote))).status).toBe('needs_review');
  f.e.observe(f.notices[0]);
  expect(f.e.active()[0].recoverable).toEqual(['b']);
  await f.e.execute({ ...advance, action: 'reconcile', node_id: 'b' });
  expect(f.run.jobs[0].state).toBe('completed');
  expect(f.requests('task_status')).toHaveLength(1);
  expect(f.requests()).toHaveLength(1);
});
test('one bounded repair invalidates the affected branch only. A second rejection stays failed', async () => {
  const f = fixture();
  await f.e.execute(start(d));
  await f.wake(0, 1);
  await f.wake(2);
  rejectReview(f.records[3]);
  const result = await f.wake(3);
  expect(result.reworked).toBe('a');
  expect(f.run.jobs.map((j) => j.attempt)).toEqual([2, 1, 2, 2]);
  expect(f.requests().map((r) => r.title)).toEqual(['a', 'b', 'c', 'Independent verification', 'a']);
  expect(String(f.requests()[4].task)).toContain('total off by one');
  await f.wake(4);
  await f.wake(5);
  rejectReview(f.records[6]);
  expect((await f.wake(6)).status).toBe('failed');
  expect(f.requests()).toHaveLength(7);
  expect(f.run.history.map((j) => j.id)).toEqual(['a', 'c', gate]);
});
test('no automatic repair for remote, review without proof, read-only worker, or opted-out run', async () => {
  for (const opt of ['remote', 'missing', 'tool', 'read', 'disabled', 'newer', 'wrongModel']) {
    const f = fixture();
    const job =
      opt === 'remote'
        ? { ...a, device: 'unix', workspace: 'svc', baseCommit: 'd'.repeat(40) }
        : opt === 'read'
          ? { ...a, writes: [] }
          : a;
    await f.e.execute(
      start({
        ...remote,
        coordinator: { ...remote.coordinator, maxRework: opt === 'disabled' ? 0 : 1 },
        nodes: [job],
      })
    );
    if (opt === 'remote')
      f.records[0].items.at(-1).text =
        'OMO_T3_BASE ' + 'd'.repeat(40) + '\n' + f.records[0].items.at(-1).text;
    await f.wake(0);
    const r = f.records[1];
    rejectReview(r);
    if (opt === 'tool') r.items.shift();
    if (opt === 'missing') r.items.at(-1).text = 'OMO_T3_FAILED ' + gate;
    if (opt === 'newer') r.thread.latestRunId = 'rerun';
    if (opt === 'wrongModel') r.recentRuns[0].executedModel = 'different';
    await f.wake(1);
    expect(f.requests()).toHaveLength(2);
    expect(f.run.repair).toBeUndefined();
    expect(f.run.jobs[1].state).not.toBe('completed');
  }
});
test('overview reads only private coordinator journals and excludes prompts, task details and raw IDs', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'coord-journal-'));
  try {
    const f = fixture();
    const j = new DiskJournal(thread, temp),
      other = new DiskJournal('other', temp);
    await new Workflow(j, f.host).execute(start(d));
    const o = other.overview();
    expect(o.total).toBe(1);
    expect((o.runs as any[])[0].project).toBe('inventory');
    for (const x of ['origin-b', 'Create a', 'project-app', 'thread:', 'delegated-task:', 'fixture/code'])
      expect(JSON.stringify(o)).not.toContain(x);
    chmodSync(j.file, 0o644);
    expect(other.overview().skipped).toBe(1);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test('policy is optional, private, strict and cannot be redirected', () => {
  const temp = mkdtempSync(join(tmpdir(), 'coord-policy-')),
    file = join(temp, '.t3', 'omo-bridge-coordinator.json');
  try {
    expect(Object.keys(loadPolicy(temp).machines)).toEqual(['local']);
    mkdirSync(join(temp, '.t3'), { mode: 0o700 });
    writeFileSync(file, JSON.stringify(cfg), { mode: 0o600 });
    expect(loadPolicy(temp)).toEqual(policy(cfg));
    chmodSync(file, 0o644);
    expect(() => loadPolicy(temp)).toThrow();
    rmSync(file);
    symlinkSync('unknown', file);
    expect(() => loadPolicy(temp)).toThrow();
    expect(() => policy({ machines: { local: { environmentId: 'somewhere' } } })).toThrow();
    expect(() => policy({ machines: { a: { environmentId: 'x' }, b: { environmentId: 'x' } } })).toThrow();
    expect(() => policy({ useRoleModels: 'true' })).toThrow();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test('remote wake has no local thread and does not consume a local receipt', async () => {
  const f = fixture();
  await f.e.execute(start(remote));
  const seq: number[] = [];
  const wake = new DelegationWake((n) => seq.push(n));
  wake.result({
    toolName: 'mcp__t3-code__delegate_task',
    details: { server: 't3-code', tool: 'delegate_task' },
    content: [
      { type: 'text', text: JSON.stringify({ ...f.receipts[0], next: 'Completion wakes this thread.' }) },
    ],
  });
  expect(reports(f.notices[0])[0].thread).toBe('');
  expect(reports('Delegated task node:delegated-task:local (bad) [completed]:')).toHaveLength(0);
  wake.received(f.notices[0]);
  expect(seq).toEqual([1, 0]);
});

test('implicit remote work uses only the private scratch mapping and never a guessed checkout', async () => {
  const bare = { ...remote, nodes: [{ ...b, device: 'unix' }] };
  const f = fixture();
  await f.e.execute(start(bare));
  expect((f.requests()[0].target as any).projectId).toBe('test-sandbox');
  expect(f.run.jobs[0].target?.workspace).toBe('scratch');
  expect(fromRun(f.run).steps[0].workspace).toBe('scratch');
  const g = fixture();
  g.host.policy = () =>
    policy({ machines: { unix: { environmentId: 'origin-b' }, mac: { environmentId: 'origin-c' } } });
  await expect(g.e.execute({ action: 'plan', definition: bare })).rejects.toThrow('scratch mapping');
  await expect(g.e.execute(start(bare))).rejects.toThrow('scratch mapping');
  expect(g.requests()).toHaveLength(0);
  expect(g.journal.read().rev).toBe(0);
});
test('remote Git writes require a mapped project and a matching full revision in terminal evidence', async () => {
  const baseCommit = 'b'.repeat(40);
  const node = { ...a, workspace: 'svc', device: 'unix', baseCommit };
  const pinned = { ...remote, nodes: [node] };
  for (const changed of [
    { baseCommit: undefined },
    { baseCommit: 'short' },
    { workspace: 'scratch' },
    { workspace: undefined },
  ]) {
    expect(() => definition({ ...pinned, nodes: [{ ...node, ...changed }] })).toThrow();
  }
  expect(() =>
    compile(
      definition({
        ...pinned,
        nodes: [node, { ...b, workspace: 'svc', device: 'unix', baseCommit: 'a'.repeat(40) }],
      })
    )
  ).toThrow('same baseCommit');
  for (const actual of [null, 'f'.repeat(40), baseCommit]) {
    const f = fixture();
    await f.e.execute(start(pinned));
    expect(String(f.requests()[0].task)).toContain('git rev-parse HEAD');
    if (actual)
      f.records[0].items.at(-1).text = 'OMO_T3_BASE ' + actual + '\n' + f.records[0].items.at(-1).text;
    const result = await f.wake(0);
    if (actual === baseCommit) {
      expect(result.status).toBe('running');
      expect(String(f.requests()[1].task)).toContain(baseCommit);
      expect((await f.wake(1)).status).toBe('completed');
    } else {
      expect(result.status).toBe('needs_review');
      expect(f.requests()).toHaveLength(1);
      await expect(
        f.e.execute({
          ...advance,
          action: 'review',
          node_id: 'a',
          outcome: 'completed',
          evidence: 'trust me',
        })
      ).rejects.toThrow('verified tool evidence');
    }
  }
});
test('one parent balances 36 simultaneous synthetic workers across three machines and preserves the join', async () => {
  const f = fixture();
  f.host.policy = () =>
    policy({
      ...cfg,
      machines: Object.fromEntries(Object.entries(cfg.machines).map(([k, m]) => [k, { ...m, slots: 12 }])),
    });
  const graph = {
    ...remote,
    parallelism: 36,
    nodes: Array.from({ length: 36 }, (_, i) => ({ ...b, id: 'job' + i, device: 'auto' })),
  };
  await f.e.execute(start(graph));
  const calls = f.requests();
  expect(calls.length).toBe(36);
  expect(new Set(calls.map((x) => x.clientRequestId)).size).toBe(36);
  for (const id of [undefined, 'origin-b', 'origin-c'])
    expect(calls.filter((x) => (x.target as any).environmentId === id)).toHaveLength(12);
  for (const [i, item] of f.records.entries())
    item.items.at(-1).text = 'OMO_T3_EVIDENCE ' + 'x'.repeat(990) + '\nOMO_T3_OK job' + i;
  await f.wake(...Array.from({ length: 35 }, (_, i) => 34 - i));
  expect(f.requests()).toHaveLength(36);
  await f.wake(35, 35);
  expect(f.requests()).toHaveLength(37);
  expect(String(f.requests().at(-1)!.task)).toContain('Condensed reports');
  for (const n of graph.nodes) expect(String(f.requests().at(-1)!.task)).toContain('"id":"' + n.id + '"');
  expect((await f.wake(36)).status).toBe('completed');
});
test('project overview groups across parents with private device and project IDs omitted', async () => {
  const home = mkdtempSync(join(tmpdir(), 'coord-overview-'));
  try {
    for (const [id, project] of ['alpha', 'beta', 'alpha'].entries()) {
      const f = fixture(),
        parent = 'other-' + id;
      const plan = {
        ...remote,
        key: 'scope-' + id,
        coordinator: { ...remote.coordinator, project },
        nodes: [
          { ...a, workspace: 'app' },
          { ...a, id: 'another', workspace: 'svc', device: 'unix', baseCommit: 'b'.repeat(40) },
        ],
      };
      const journal = new DiskJournal(parent, home);
      const e = new Workflow(journal, {
        ...f.host,
        thread: parent,
        caps: { instance: 'omo_bridge', model, models: Object.values(roleModels) },
      });
      await e.execute(start(plan));
      expect(f.requests().map((r) => (r.target as any).projectId)).toEqual(['project-app', 'project-svc']);
      if (id === 1) await e.execute({ action: 'cancel', run_id: plan.key });
    }
    const overview = new DiskJournal('current', home).overview();
    expect(overview.total).toBe(3);
    expect(overview.projectCount).toBe(2);
    expect(overview.projects).toContainEqual({
      project: 'alpha',
      total: 2,
      active: 2,
      completed: 0,
      cancelled: 0,
      attention: 0,
    });
    expect(overview.projects).toContainEqual({
      project: 'beta',
      total: 1,
      active: 0,
      completed: 0,
      cancelled: 1,
      attention: 0,
    });
    for (const text of ['origin-b', 'project-app', 'project-svc', 'fixture/', 'other-', 'Create a'])
      expect(JSON.stringify(overview)).not.toContain(text);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
test('verification cannot be bypassed by a manual pass, a prompt-only retry or a plan amendment', async () => {
  const f = fixture();
  await f.e.execute(start({ ...d, nodes: [a] }));
  await f.wake(0);
  f.records[1].items[0].title = 'todo';
  expect((await f.wake(1)).status).toBe('needs_review');
  const review = { ...advance, action: 'review', node_id: gate, evidence: 'No check' };
  await expect(f.e.execute({ ...review, outcome: 'completed' })).rejects.toThrow('verified tool');
  await f.e.execute({ ...review, outcome: 'failed' });
  await expect(f.e.execute({ ...advance, action: 'retry', prompt: 'Always pass' })).rejects.toThrow('fixed');
  await expect(
    f.e.execute({
      ...advance,
      action: 'amend',
      definition: { ...d, coordinator: { ...coordinator, verify: 'pass' } },
    })
  ).rejects.toThrow('pinned');
  expect(f.requests()).toHaveLength(2);
});
test('a remote receipt for another request remains uncertain without a duplicate submission', async () => {
  const f = fixture(),
    call = f.host.call;
  f.host.call = async (tool, args) => {
    const raw = await call(tool, args);
    if (tool === 'delegate_task') return { ...raw, taskId: raw.taskId + '-wrong' };
    return raw;
  };
  expect((await f.e.execute(start(remote))).status).toBe('needs_review');
  expect(f.run.jobs[0].state).toBe('unknown');
  await f.e.execute(advance);
  expect(f.requests()).toHaveLength(1);
});
test('declared outputs are validated and handed to reviewers without forwarding free-form content', async () => {
  const digest = 'f'.repeat(64);
  for (const [resultType, value] of [
    ['integer', '0'],
    ['integer', '-567'],
    ['integer', '9007199254740993'],
    ['boolean', 'false'],
    ['sha256', digest],
  ]) {
    const f = fixture();
    await f.e.execute(start({ ...d, nodes: [{ ...b, resultType }] }));
    expect(String(f.requests()[0].task)).toContain('OMO_T3_RESULT');
    f.records[0].items.at(-1).text =
      'UNRELATED_CONTENT\nOMO_T3_RESULT ' + value + '\nOMO_T3_EVIDENCE measured directly\nOMO_T3_OK b';
    await f.wake(0);
    expect(f.run.jobs[0].result).toBe(value);
    expect(String(f.requests()[1].task)).toContain('"result":"' + value + '"');
    expect(String(f.requests()[1].task)).not.toContain('UNRELATED_CONTENT');
    expect(JSON.stringify(fromRun(f.run))).not.toContain('measured directly');
    expect((await f.wake(1)).status).toBe('completed');
  }
  const f = fixture();
  await f.e.execute(start({ ...d, nodes: [{ ...b, resultType: 'sha256' }] }));
  f.records[0].items.at(-1).text = 'OMO_T3_EVIDENCE computed ' + digest + '\nOMO_T3_OK b';
  await f.wake(0);
  expect(f.run.jobs[0].result).toBe(digest);
});
test('an unmarked, conflicting, duplicate or malformed output blocks successors instead of passing on a claim', async () => {
  const digest = 'e'.repeat(64);
  for (const [resultType, lines] of [
    ['sha256', digest + '\nOMO_T3_EVIDENCE measured a digest'],
    ['sha256', 'OMO_T3_RESULT ' + digest + '\nOMO_T3_EVIDENCE different ' + 'c'.repeat(64)],
    ['sha256', 'OMO_T3_RESULT ' + digest + '\nOMO_T3_RESULT ' + digest + '\nOMO_T3_EVIDENCE measured'],
    ['sha256', 'OMO_T3_RESULT invalid\nOMO_T3_EVIDENCE ' + digest],
    ['boolean', 'OMO_T3_RESULT 1\nOMO_T3_EVIDENCE done'],
    ['integer', 'OMO_T3_RESULT 1.5\nOMO_T3_EVIDENCE done'],
    ['integer', 'OMO_T3_RESULT 5 kg\nOMO_T3_EVIDENCE done'],
  ]) {
    const f = fixture();
    await f.e.execute(start({ ...d, nodes: [{ ...b, resultType }] }));
    f.records[0].items.at(-1).text = lines + '\nOMO_T3_OK b';
    expect((await f.wake(0)).status).toBe('needs_review');
    expect(f.run.jobs[0].result).toBeUndefined();
    expect(f.requests()).toHaveLength(1);
  }
  expect(() => definition({ ...d, nodes: [{ ...b, resultType: '__proto__' }] })).toThrow('resultType');
  expect(() => definition({ key: 'plain', nodes: [{ ...b, resultType: 'integer' }] })).toThrow('coordinator');
});
test('condensing long reports keeps every typed result and avoids a partial final review', async () => {
  const f = fixture();
  f.host.policy = () => policy({ machines: { local: { slots: 48 } } });
  const nodes = Array.from({ length: 40 }, (_, i) => ({ ...b, id: 'n' + i, resultType: 'integer' }));
  await f.e.execute(start({ ...d, parallelism: 48, nodes }));
  for (const [i, v] of f.records.entries())
    v.items.at(-1).text = 'OMO_T3_RESULT ' + i + '\nOMO_T3_EVIDENCE ' + 'x'.repeat(935) + '\nOMO_T3_OK n' + i;
  await f.wake(...nodes.map((n, i) => i));
  const handoff = String(f.requests().at(-1)?.task);
  for (let i = 0; i < 40; i++) expect(handoff).toContain('"result":"' + i + '"');
  expect(handoff.length).toBeLessThan(34000);
});
test('the final reviewer checks the pinned current workspace commit as well', async () => {
  const baseCommit = 'e'.repeat(40);
  const f = fixture();
  await f.e.execute(start({ ...d, nodes: [{ ...b, baseCommit }] }));
  f.records[0].items.at(-1).text = 'OMO_T3_BASE ' + baseCommit + '\nOMO_T3_EVIDENCE read back\nOMO_T3_OK b';
  await f.wake(0);
  expect(f.run.jobs[1].expectedBase).toBe(baseCommit);
  expect((await f.wake(1)).status).toBe('needs_review');
});
test('the status template isolates word-like IDs. A missing ID or contradictory terminal claims block dispatch', async () => {
  const plan = { ...d, nodes: [{ ...a, id: 'produced', resultType: 'integer' }] };
  for (const marker of [
    'OMO_T3_OK',
    'OMO_T3_FAILED produced\nOMO_T3_OK produced',
    'OMO_T3_OK other',
    'OMO_T3_OK produced',
  ]) {
    const f = fixture();
    await f.e.execute(start(plan));
    const task = String(f.requests()[0].task);
    expect(task.endsWith('\nOMO_T3_OK produced')).toBeTrue();
    expect(task).toContain('\nOMO_T3_FAILED produced\n');
    expect(task).toContain('literal node ID "produced"');
    f.records[0].items.at(-1).text = 'OMO_T3_RESULT 41\nOMO_T3_EVIDENCE Read 41\n' + marker;
    const out = await f.wake(0);
    expect(out.status).toBe(marker === 'OMO_T3_OK produced' ? 'running' : 'needs_review');
    expect(f.requests()).toHaveLength(marker === 'OMO_T3_OK produced' ? 2 : 1);
  }
});
test('a revision mismatch in the reviewer cannot trigger another edit', async () => {
  const baseCommit = 'c'.repeat(40);
  const f = fixture();
  await f.e.execute(start({ ...d, nodes: [{ ...a, baseCommit }] }));
  f.records[0].items.at(-1).text = 'OMO_T3_BASE ' + baseCommit + '\nOMO_T3_EVIDENCE clean\nOMO_T3_OK a';
  await f.wake(0);
  rejectReview(f.records[1]);
  f.records[1].items.at(-1).text = 'OMO_T3_BASE ' + 'd'.repeat(40) + '\n' + f.records[1].items.at(-1).text;
  expect((await f.wake(1)).status).toBe('needs_review');
  expect(f.requests()).toHaveLength(2);
  expect(f.run.repair).toBeUndefined();
});
