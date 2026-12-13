import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { definition, Workflow, DiskJournal, emptyBook, Refusal, type Host, type ObjectMap } from './workflow';

const thread = 't3-fixture-parent',
  model = 'fixture-provider/sample-model';
const caps = {
  parentThreadId: thread,
  inheritedProviderInstanceId: 'omo_bridge',
  inheritedModel: model,
  providers: [{ providerInstanceId: 'omo_bridge' }],
  features: { appOwnedSubagents: true },
};
const job = (id: string, ...deps: string[]) => ({ id, prompt: 'Only test ' + id, dependsOn: deps });
const def = { key: 'test', nodes: [job('a'), job('b'), job('c', 'a', 'b')] };
const start = { action: 'start', definition: def },
  advance = { action: 'advance', run_id: 'test' };
function fixture() {
  let book = emptyBook(thread);
  const journal = {
    read: () => structuredClone(book),
    write: (b: typeof book) => {
      b.rev++;
      book = structuredClone(b);
    },
  };
  const requests: { tool: string; input: ObjectMap }[] = [],
    receipts: any[] = [];
  const responses = new Map<string, any>();
  let inflight = 0,
    peak = 0;
  const host: Host = {
    thread,
    model,
    call: async (tool, input) => {
      requests.push({ tool, input });
      if (tool === 'orchestrator_capabilities') return caps;
      if (tool === 'delegate_task') {
        const id = String(input.title),
          i = receipts.length;
        const r = {
          taskId: 'node:delegated-task:' + i,
          childThreadId: 'thread:delegated-task:' + i,
          childRunId: 'run-' + i,
          providerInstanceId: 'omo_bridge',
          model,
          status: 'starting',
          link: '[' + id + '](t3-thread://fixture/' + i + ')',
        };
        receipts.push(r);
        responses.set(r.childThreadId, {
          thread: {
            threadId: r.childThreadId,
            parentThreadId: thread,
            relationshipToParent: 'subagent',
            providerInstanceId: 'omo_bridge',
            latestRunId: r.childRunId,
          },
          recentRuns: [
            {
              runId: r.childRunId,
              status: 'completed',
              providerInstanceId: 'omo_bridge',
              model,
              executedModel: model,
            },
          ],
          items: [{ type: 'assistant_message', text: 'result\nOMO_T3_OK ' + id, runId: r.childRunId }],
        });
        peak = Math.max(peak, ++inflight);
        await Promise.resolve();
        inflight--;
        return r;
      }
      if (tool === 't3_thread_read') return responses.get(String(input.threadId));
      if (tool === 'task_cancel') return { status: 'cancelled', taskId: input.taskId };
      if (tool === 't3_thread_send')
        return {
          delivery: 'steered',
          threadId: input.threadId,
          runId: receipts.find((r) => r.childThreadId === input.threadId)?.childRunId,
        };
      throw Error(tool);
    },
  };
  function notice(i: number, state = 'completed') {
    const r = receipts[i];
    return (
      'Delegated task ' + r.taskId + ' (job) in child thread ' + r.childThreadId + ' [' + state + ']:\nOK\n'
    );
  }
  return {
    journal,
    host,
    requests,
    receipts,
    responses,
    notice,
    engine: new Workflow(journal, host),
    peak: () => peak,
    call: (name: string) => requests.filter((t) => t.tool === name).map((t) => t.input),
    msg: (i: number) => responses.get(receipts[i].childThreadId),
  };
}

test('parallel set of twelve, one join, reordered and duplicated completion notices, no polling', async () => {
  const f = fixture(),
    e = f.engine;
  const nodes = Array.from({ length: 12 }, (_, i) => job('w' + i));
  const a = {
    action: 'start',
    definition: { key: 'test', nodes: [...nodes, job('verify', ...nodes.map((n) => n.id))] },
  };
  const first = await e.execute(a);
  expect(first.status).toBe('running');
  expect(f.peak()).toBe(12);
  expect(f.call('orchestrator_capabilities').length).toBe(1);
  expect(new Set(f.call('delegate_task').map((t) => t.clientRequestId)).size).toBe(12);
  expect((await e.execute(a)).reused).toBeTrue();
  expect(f.receipts).toHaveLength(12);
  await e.execute(advance);
  expect(f.call('t3_thread_read')).toHaveLength(0);
  e.observe(f.notice(1).replace('thread:delegated-task:1', 'thread:delegated-task:2'));
  await e.execute(advance);
  expect(f.call('t3_thread_read')).toHaveLength(0);
  e.observe([11, 10, 8, 9, 0, 2, 4, 6, 1, 1, 3, 5].map((i) => f.notice(i)).join('\n'));
  await e.execute(advance);
  expect(f.call('t3_thread_read')).toHaveLength(11);
  expect(f.receipts).toHaveLength(12);
  e.observe(f.notice(7));
  await e.execute(advance);
  expect(f.receipts).toHaveLength(13);
  expect(f.call('delegate_task').at(-1)?.title).toBe('verify');
  expect(
    f
      .call('delegate_task')
      .every(
        (t) =>
          t.mode === 'async' &&
          JSON.stringify(t.target) === JSON.stringify({ providerInstanceId: 'omo_bridge', model })
      )
  ).toBeTrue();
  e.observe(f.notice(12));
  expect((await e.execute(advance)).status).toBe('completed');
  expect(f.call('orchestrator_capabilities')).toHaveLength(1);
  expect(f.call('t3_thread_read')).toHaveLength(13);
});
test('validates the complete graph before dispatch', async () => {
  const f = fixture();
  for (const nodes of [
    [],
    [job('a'), job('a')],
    [job('a', 'b')],
    [job('a', 'a')],
    [job('a', 'b'), job('b', 'a')],
    [job('ok'), job('x', 'y'), job('y', 'x')],
    [job('a'), job('b', 'a', 'a')],
    [{ ...job('a'), providerInstanceId: 'unknown' }],
    [{ ...job('a'), prompt: '' }],
    [{ ...job('a'), role: 'unsafe' }],
    [{ ...job('a'), isolation: 'bad' }],
    [job('../x')],
  ]) {
    await expect(f.engine.execute({ action: 'start', definition: { key: 'x', nodes } })).rejects.toThrow();
  }
  for (const n of [0, 1.2, 65, '1']) expect(() => definition({ ...def, parallelism: n })).toThrow();
  expect(f.requests).toHaveLength(0);
});
test('failed work blocks dependents; only failed tasks retry and successful siblings are retained', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  f.msg(0).items[0].text = 'failed\nOMO_T3_FAILED a';
  e.observe(f.notice(0) + f.notice(1));
  expect((await e.execute(advance)).status).toBe('failed');
  await expect(e.execute({ ...advance, action: 'retry', node_id: 'b' })).rejects.toThrow();
  await e.execute({ ...advance, action: 'retry', node_id: 'a', prompt: 'Try with repaired fixture' });
  expect(f.call('delegate_task').map((t) => t.title)).toEqual(['a', 'b', 'a']);
  expect(f.call('delegate_task')[2].clientRequestId).not.toBe(f.call('delegate_task')[0].clientRequestId);
  e.observe(f.notice(0));
  await e.execute(advance);
  expect(f.receipts).toHaveLength(3);
  e.observe(f.notice(2));
  await e.execute(advance);
  expect(f.call('delegate_task').at(-1)?.title).toBe('c');
  e.observe(f.notice(3));
  expect((await e.execute(advance)).status).toBe('completed');
});
test('amend invalidates transitive dependents and never reuses old attempt numbers after removal', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  await expect(e.execute({ ...advance, action: 'amend', definition: def })).rejects.toThrow();
  e.observe(f.notice(0) + f.notice(1));
  await e.execute(advance);
  e.observe(f.notice(2));
  await e.execute(advance);
  await e.execute({
    ...advance,
    action: 'amend',
    definition: { ...def, nodes: [{ ...job('a'), prompt: 'change' }, ...def.nodes.slice(1)] },
  });
  expect(f.call('delegate_task').map((t) => t.title)).toEqual(['a', 'b', 'c', 'a']);
  e.observe(f.notice(3));
  await e.execute(advance);
  e.observe(f.notice(4));
  await e.execute(advance);
  await e.execute({ ...advance, action: 'amend', definition: { ...def, nodes: [job('b')] } });
  await e.execute({ ...advance, action: 'amend', definition: def });
  expect(new Set(f.call('delegate_task').map((t) => t.clientRequestId)).size).toBe(6);
});
test('unknown outcomes are held across restart; no silent replay on a changed key definition', async () => {
  const f = fixture(),
    e = f.engine,
    call = f.host.call;
  f.host.call = async (t, i) => {
    const reply = await call(t, i);
    if (t === 'delegate_task') throw Error('fake private transport data');
    return reply;
  };
  expect((await e.execute(start)).status).toBe('needs_review');
  const e2 = new Workflow(f.journal, { thread, call });
  await expect(e2.execute({ ...start, definition: { ...def, nodes: [job('q')] } })).rejects.toThrow();
  await expect(e2.execute({ ...advance, action: 'retry' })).rejects.toThrow();
  expect((await e2.execute(start)).reused).toBeTrue();
  await e2.execute(advance);
  expect(f.receipts).toHaveLength(2);
  expect(JSON.stringify(f.journal.read())).not.toContain('fake private');
});
test('fresh process restores the exact graph from the journal; never rechecks capabilities between waves', async () => {
  const f = fixture();
  await f.engine.execute(start);
  const e = new Workflow(f.journal, { thread, call: f.host.call });
  e.observe(f.notice(0) + f.notice(1));
  expect(e.active()[0].notified).toEqual(['a', 'b']);
  await e.execute(advance);
  expect(f.receipts).toHaveLength(3);
  expect(f.call('orchestrator_capabilities')).toHaveLength(1);
  expect((await e.execute({ ...advance, action: 'attach' })).status).toBe('running');
});
test('invalid child identity and forged completion cannot release the join; explicit reconcile after restored record', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  f.msg(0).thread.parentThreadId = 'other';
  f.msg(1).recentRuns[0].status = 'running';
  e.observe(f.notice(0) + f.notice(1));
  const result = await e.execute(advance);
  expect(result.status).toBe('needs_review');
  expect(f.receipts).toHaveLength(2);
  await e.execute(advance);
  expect(f.call('t3_thread_read')).toHaveLength(2);
  f.msg(0).thread.parentThreadId = thread;
  f.msg(1).recentRuns[0].status = 'completed';
  for (const node_id of ['a', 'b']) await e.execute({ ...advance, action: 'reconcile', node_id });
  await e.execute(advance);
  expect(f.receipts).toHaveLength(3);
});
test('truncation or a missing executed model requires parent review and evidence', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  f.msg(0).items[0].textTruncated = true;
  delete f.msg(1).recentRuns[0].executedModel;
  e.observe(f.notice(0) + f.notice(1));
  expect((await e.execute(advance)).status).toBe('needs_review');
  await expect(
    e.execute({ ...advance, action: 'review', node_id: 'a', outcome: 'completed' })
  ).rejects.toThrow();
  for (const node_id of ['a', 'b'])
    await e.execute({
      ...advance,
      action: 'review',
      node_id,
      outcome: 'completed',
      evidence: 'Compared the saved files.',
    });
  expect(f.receipts).toHaveLength(2);
  await e.execute(advance);
  expect(f.receipts).toHaveLength(3);
});
test('cancellation stops only selected active delegates; pending tasks never start during whole graph stop', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  await e.execute({ ...advance, action: 'cancel', node_id: 'a' });
  expect(f.call('task_cancel').map((t) => t.taskId)).toEqual([f.receipts[0].taskId]);
  expect((await e.execute({ ...advance, action: 'cancel' })).status).toBe('cancelled');
  e.observe(f.notice(0) + f.notice(1));
  await e.execute(advance);
  expect(f.call('task_cancel')).toHaveLength(2);
  expect(f.receipts).toHaveLength(2);
});
test('steering is restricted to running, unreported jobs', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  const send = { ...advance, action: 'send', node_id: 'b', message: 'Stay within scope' };
  expect((await e.execute(send)).delivery).toBe('steered');
  e.observe(f.notice(1));
  await expect(e.execute(send)).rejects.toThrow();
  await expect(e.execute({ ...send, node_id: 'c' })).rejects.toThrow();
  expect(f.call('t3_thread_send')).toHaveLength(1);
});
test('saved definition is inert, run_saved requires a fresh key and obeys its limit', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute({ action: 'save', definition: { ...def, parallelism: 1 } });
  const load = await e.execute({ action: 'load', name: 'test' });
  expect(load.definition).toBeDefined();
  expect(f.requests).toHaveLength(0);
  const args = { action: 'run_saved', name: 'test', key: 'fresh' };
  await e.execute(args);
  expect(f.receipts).toHaveLength(1);
  expect((await e.execute(args)).reused).toBeTrue();
  e.observe(f.notice(0));
  await e.execute({ ...advance, run_id: 'fresh' });
  expect(f.receipts).toHaveLength(2);
});
test('permissions, provider mismatch and disabled capability cannot start an alternate worker', async () => {
  const f = fixture(),
    e = f.engine;
  for (const patch of [
    { parentThreadId: 'other' },
    { features: {} },
    { inheritedProviderInstanceId: 'other' },
    { providers: [] },
  ]) {
    f.host.call = async () => ({ ...caps, ...patch });
    await expect(e.execute(start)).rejects.toThrow();
  }
  f.host.call = async (t) => {
    if (t === 'delegate_task') throw new Refusal('denied');
    return caps;
  };
  expect((await e.execute(start)).status).toBe('failed');
  expect(f.receipts).toHaveLength(0);
});
test('atomic, private, per-thread journal rejects stale writes, cross-thread data and symlinks', () => {
  const home = mkdtempSync(join(tmpdir(), 'omo-journal-'));
  try {
    const a = new DiskJournal(thread, home),
      b = new DiskJournal('thread/../../other', home);
    const x = a.read(),
      stale = a.read();
    a.write(x);
    expect(statSync(a.file).mode & 0o777).toBe(0o600);
    expect(statSync(a.directory).mode & 0o777).toBe(0o700);
    expect(() => a.write(stale)).toThrow('Stale');
    expect(() => b.write(x)).toThrow();
    expect(JSON.parse(readFileSync(a.file, 'utf8')).rev).toBe(1);
    symlinkSync(a.file, b.file);
    expect(() => b.read()).toThrow('Unsafe');
    writeFileSync(a.file, 'not-json');
    expect(() => a.read()).toThrow();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a stop without a wake is confirmed on the matching run, and a late notification cannot launch followups', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  const call = f.host.call;
  const waits: ObjectMap[] = [];
  f.host.call = async (tool, input) => {
    if (tool === 'task_cancel') return { taskId: input.taskId, status: 'cancel_requested' };
    if (tool === 't3_thread_wait') {
      waits.push(input);
      return { ...input, timedOut: false, status: 'interrupted' };
    }
    return call(tool, input);
  };
  const outcome = await e.execute({ ...advance, action: 'cancel' });
  expect(outcome.status).toBe('cancelled');
  expect(waits.map((w) => w.runId)).toEqual(['run-0', 'run-1']);
  expect(waits.map((w) => w.threadId)).toEqual(f.receipts.map((r) => r.childThreadId));
  e.observe(f.notice(0) + f.notice(1));
  await e.execute(advance);
  expect(f.receipts).toHaveLength(2);
  expect(e.active()).toEqual([]);
});
test('an unmatched wait cannot confirm cancellation, later explicit reconciliation never replays work', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  const call = f.host.call;
  f.host.call = async (tool, input) => {
    if (tool === 'task_cancel') return { taskId: input.taskId, status: 'cancel_requested' };
    if (tool === 't3_thread_wait')
      return { ...input, runId: 'unrelated', timedOut: false, status: 'interrupted' };
    return call(tool, input);
  };
  expect((await e.execute({ ...advance, action: 'cancel' })).status).toBe('cancelling');
  for (let i = 0; i < 2; i++) {
    f.msg(i).recentRuns[0].status = 'interrupted';
    await e.execute({ ...advance, action: 'reconcile', node_id: i ? 'b' : 'a' });
  }
  expect((await e.execute({ ...advance, action: 'snapshot' })).status).toBe('cancelled');
  expect(f.receipts).toHaveLength(2);
  expect(f.call('t3_thread_read')).toHaveLength(2);
});
test('skipped nodes have no prior dispatch when a failed prerequisite is retried', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  f.msg(0).recentRuns[0].status = 'failed';
  e.observe(f.notice(0, 'failed') + f.notice(1));
  await e.execute(advance);
  await e.execute({ ...advance, action: 'retry', node_id: 'a' });
  e.observe(f.notice(2));
  await e.execute(advance);
  expect(f.journal.read().runs[0].jobs.map((j) => j.attempt)).toEqual([2, 1, 1]);
});
test('a cancellation targeting an already settled run cannot rewrite its successful result', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  e.observe(f.notice(0) + f.notice(1));
  await e.execute(advance);
  e.observe(f.notice(2));
  await e.execute(advance);
  expect((await e.execute({ ...advance, action: 'cancel' })).status).toBe('completed');
  expect(f.call('task_cancel')).toHaveLength(0);
});

test('preview validates an OmO SDK definition, respects the limit and has no side effects', async () => {
  const f = fixture();
  const input = {
    ...def,
    parallelism: 1,
    nodes: [job('c', 'b', 'a'), { ...job('b'), label: 'B', task_summary: 'B task' }, job('a')],
  };
  const r = await f.engine.execute({ action: 'plan', definition: input });
  expect(r.levels).toEqual([['b', 'a'], ['c']]);
  expect(r.firstDispatch).toEqual(['b']);
  expect(r.submitted).toBeFalse();
  expect(r.nodes).not.toContainEqual(expect.objectContaining({ prompt: expect.anything() }));
  expect((r.nodes as any)[1].title).toBe('B task');
  await expect(
    f.engine.execute({ action: 'plan', definition: { ...def, nodes: [job('a', 'b'), job('b', 'a')] } })
  ).rejects.toThrow();
  f.host.skills = new Set(['ulw-plan']);
  await expect(
    f.engine.execute({
      action: 'plan',
      definition: { ...def, nodes: [{ ...job('a'), load_skills: ['absent'] }] },
    })
  ).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  expect(f.journal.read()).toEqual(emptyBook(thread));
});
test('invalid selectors cannot cancel or retry all tasks, ambiguous keys are rejected', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  for (const bad of [
    { node_id: '' },
    { node_id: null },
    { node_ids: ['a'] },
    { node_id: 'lost' },
    { key: 'test' },
  ]) {
    await expect(e.execute({ ...advance, action: 'cancel', ...bad })).rejects.toThrow();
  }
  expect(f.call('task_cancel')).toHaveLength(0);
  await e.execute({ ...advance, action: 'cancel' });
  for (const bad of [
    { node_id: '' },
    { node_ids: [] },
    { node_ids: null },
    { node_id: 'a', node_ids: ['b'] },
  ]) {
    await expect(e.execute({ ...advance, action: 'retry', ...bad })).rejects.toThrow();
  }
  expect(f.call('delegate_task')).toHaveLength(2);
  await expect(
    e.execute({ ...start, definition: { ...def, key: f.journal.read().runs[0].id } })
  ).rejects.toThrow();
});
test('steering must acknowledge the same run and cannot start a replacement run', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute(start);
  f.host.call = async (_tool, input) => ({
    delivery: 'steered',
    threadId: input.threadId,
    runId: 'unexpected',
  });
  await expect(
    e.execute({ ...advance, action: 'send', node_id: 'b', message: 'use the same file' })
  ).rejects.toThrow('Do not replay');
  expect(f.receipts).toHaveLength(2);
});
test('a provider explicitly unable to spawn children stops before dispatch', async () => {
  const f = fixture();
  f.host.call = async () => ({
    ...caps,
    providers: [{ providerInstanceId: 'omo_bridge', canRunChildTask: false }],
  });
  await expect(f.engine.execute(start)).rejects.toThrow('subagent capability');
  expect(f.journal.read().runs).toHaveLength(0);
});

test('fixed-seed stress: shuffled graphs, interrupted processes, duplicate notices, many limits', async () => {
  let seed = 871167;
  function next(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  }
  function shuffled<T>(source: T[]): T[] {
    const a = source.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = next(i + 1);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  const limits = [1, 2, 3, 4, 8, 12, 16, 64];
  for (let i = 0; i < 32; i++) {
    const f = fixture(),
      n = 17 + next(16),
      limit = limits[i % limits.length];
    const specs = Array.from({ length: n }, (_, j) => {
      const parents = Array.from({ length: j }, (_, k) => 'w' + k).filter(() => next(100) < 14);
      return job('w' + j, ...parents);
    });
    const plan = { ...def, parallelism: limit, nodes: shuffled(specs) };
    let e = f.engine;
    let last = await e.execute({ action: 'start', definition: plan });
    const done = new Set<string>();
    for (let j = 0; j < n && last.status !== 'completed'; j++) {
      const jobs = last.nodes as { state: string; id: string; childThreadId?: string }[];
      const active = jobs.filter((x) => x.state === 'running');
      expect(active.length).toBeGreaterThan(0);
      expect(active.length).toBeLessThanOrEqual(limit);
      for (const live of active)
        expect(specs.find((x) => x.id === live.id)!.dependsOn.every((d) => done.has(d))).toBeTrue();
      const reported = shuffled(active).slice(0, 1 + next(active.length));
      const alerts = reported.map((x) => {
        done.add(x.id);
        const index = f.receipts.findIndex((r) => r.childThreadId === x.childThreadId);
        return f.notice(index);
      });
      if (next(4) === 1) e = new Workflow(f.journal, { thread, call: f.host.call, model });
      e.observe([...alerts, ...alerts.slice().reverse()].join('\n'));
      last = await e.execute(advance);
      // Repeat notifications from earlier turns without any second dispatch.
      e.observe(alerts.join('\n'));
      const before = f.receipts.length;
      expect((await e.execute(advance)).status).toBe(last.status);
      expect(f.receipts).toHaveLength(before);
    }
    expect(last.status).toBe('completed');
    expect(f.receipts).toHaveLength(n);
    expect(f.call('t3_thread_read')).toHaveLength(n);
    expect(f.call('orchestrator_capabilities')).toHaveLength(1);
    expect(new Set(f.call('delegate_task').map((x) => x.clientRequestId)).size).toBe(n);
  }
}, 15000);
test('a concurrent second action cannot cross the first dispatch or duplicate the batch', async () => {
  const f = fixture();
  const initial = f.engine.execute(start);
  await expect(f.engine.execute(start)).rejects.toThrow('already in progress');
  await initial;
  expect((await f.engine.execute(start)).reused).toBeTrue();
  expect(f.receipts).toHaveLength(2);
});
test('graph size, limits, UTF-8 IDs and familiar SDK metadata', async () => {
  const f = fixture();
  const nodes = Array.from({ length: 256 }, (_, i) => job('작업-' + i));
  const candidate = { action: 'plan', definition: { key: '큰-계획', nodes, parallelism: 64 } };
  const p = await f.engine.execute(candidate);
  expect(p.firstDispatch).toHaveLength(64);
  expect(p.nodes).toHaveLength(256);
  await expect(
    f.engine.execute({ action: 'plan', definition: { ...def, nodes: [...nodes, job('257')] } })
  ).rejects.toThrow();
  await expect(
    f.engine.execute({ action: 'plan', definition: { ...def, nodes, parallelism: 65 } })
  ).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
});

test('a lost submission receipt can be reconciled from its exact terminal notification and original run', async () => {
  const f = fixture(),
    e = f.engine,
    call = f.host.call;
  f.host.call = async (tool, input) => {
    if (tool === 'delegate_task') {
      f.requests.push({ tool, input });
      throw Error('timeout');
    }
    return call(tool, input);
  };
  const one = { ...def, nodes: [job('a')] };
  expect((await e.execute({ action: 'start', definition: one })).status).toBe('needs_review');
  const request = f.call('delegate_task')[0].clientRequestId;
  const suffix = 'delegated-task:command%3Amcp%3Afake%3Adelegate-task%3A' + request;
  const child = 'thread:' + suffix;
  const event = 'Delegated task node:' + suffix + ' (test) in child thread ' + child + ' [completed]:\nOK';
  const reconcile = { ...advance, action: 'reconcile', node_id: 'a' };
  e.observe(event.replaceAll(String(request), 'wrong'));
  await expect(e.execute(reconcile)).rejects.toThrow();
  expect(f.call('t3_thread_read')).toHaveLength(0);
  e.observe(event);
  expect(e.active()[0].recoverable).toEqual(['a']);
  const parentInfo = {
    threadId: child,
    providerInstanceId: 'omo_bridge',
    parentThreadId: 'other',
    relationshipToParent: 'subagent',
    runCount: 1,
    latestRunId: 'r1',
    link: '[test](t3-thread://fixture/1)',
  };
  const data = {
    thread: parentInfo,
    recentRuns: [
      {
        ordinal: 1,
        runId: 'r1',
        status: 'completed',
        model,
        executedModel: model,
        providerInstanceId: 'omo_bridge',
      },
    ],
    items: [{ type: 'assistant_message', runId: 'r1', text: 'OMO_T3_OK a' }],
  };
  f.responses.set(child, data);
  await expect(e.execute(reconcile)).rejects.toThrow('Mismatched child identity');
  parentInfo.parentThreadId = thread;
  parentInfo.runCount = 2;
  await expect(e.execute(reconcile)).rejects.toThrow('single original run');
  expect(f.journal.read().runs[0].jobs[0].childThreadId).toBeUndefined();
  parentInfo.runCount = 1;
  expect((await e.execute(reconcile)).status).toBe('completed');
  expect(f.journal.read().runs[0].jobs[0].childThreadId).toBe(child);
  expect(f.call('delegate_task')).toHaveLength(1);
});
test('terminal dispatch receipts request immediate verification, duplicate or mismatched identity is held', async () => {
  const f = fixture(),
    call = f.host.call;
  f.host.call = async (t, i) => {
    const v = await call(t, i);
    if (t === 'delegate_task') {
      if (i.title === 'a') return { ...v, status: 'completed' };
      return { ...v, childThreadId: 'thread:delegated-task:unrelated' };
    }
    return v;
  };
  const r = await f.engine.execute(start);
  expect(r.received).toEqual(['a']);
  expect(r.next).toContain('advance once now');
  expect((await f.engine.execute(advance)).status).toBe('needs_review');
  expect(f.call('delegate_task')).toHaveLength(2);
});

test('save accepts the name plus definition that OmO emits, including a distinct library alias', async () => {
  const f = fixture(),
    e = f.engine;
  const d = { key: 'tiny-template', nodes: [{ id: 'a', prompt: 'Generate {{key}} {{date}} {{datetime}}' }] };
  for (const name of ['tiny-template', 'alias']) {
    const save = { action: 'save', name, definition: d };
    expect((await e.execute(save)).saved).toBe(name);
    expect((await e.execute(save)).submitted).toBeFalse();
    const loaded = await e.execute({ action: 'load', name });
    expect(loaded.definition).toEqual(definition(d));
    expect((await e.execute({ action: 'load', name, key: 'tiny-real' })).definition).toMatchObject({
      key: 'tiny-real',
    });
  }
  expect(f.receipts).toHaveLength(0);
  expect((await e.execute({ action: 'list' })).saved).toEqual(['tiny-template', 'alias']);
  const args = { action: 'run_saved', name: 'alias', key: 'tiny-real' };
  await e.execute(args);
  const task = f.call('delegate_task')[0].task;
  expect(task).toMatch(/Generate tiny-real \d{8} \d{8}-\d{6}/);
  expect((await e.execute(args)).reused).toBeTrue();
  expect(f.receipts).toHaveLength(1);
  await expect(e.execute({ action: 'save', name: 'alias', definition: def })).rejects.toThrow();
});

test('a DAG view on an existing graph is local, reversible and does not replay or release work', async () => {
  const f = fixture(),
    e = f.engine;
  const started = await e.execute(start);
  expect(started).not.toHaveProperty('panel_enabled');
  const existing = { action: 'panel', run_id: started.run_id };
  const before = f.journal.read();
  const calls = f.requests.length;
  expect((await e.execute(existing)).panel_enabled).toBe(true);
  const published = f.journal.read();
  expect(published.runs[0].jobs).toEqual(before.runs[0].jobs);
  expect(published.runs[0].revision).toBe(before.runs[0].revision);
  expect((await e.execute(existing)).panel_enabled).toBe(true);
  expect((await e.execute({ ...start, panel: true })).reused).toBeTrue();
  expect(f.journal.read().rev).toBe(published.rev);
  expect((await e.execute({ ...existing, panel: false })).panel_enabled).toBeFalse();
  expect(f.requests).toHaveLength(calls);
  await expect(e.execute({ ...existing, panel: 'true' })).rejects.toThrow('boolean');
  await expect(e.execute({ ...existing, node_id: 'a' })).rejects.toThrow('Unsupported');
  await expect(e.execute({ ...existing, run_id: 'missing' })).rejects.toThrow('Unknown');
  e.observe(f.notice(0));
  await e.execute(advance);
  expect(f.call('t3_thread_read')[0].view).toBe('messages');
  expect(f.journal.read().runs[0].jobs[0]).not.toHaveProperty('execution');
  expect(f.receipts).toHaveLength(2);
});
test('panel uses the existing receipt verification, discards text, and preserves strict completion checks', async () => {
  const f = fixture(),
    e = f.engine;
  const started = await e.execute({ ...start, panel: true });
  expect(started.panel_enabled).toBeTrue();
  const msg = f.msg(0),
    run = msg.recentRuns[0];
  const startedAt = '2024-01-01T00:00:05.100Z',
    completedAt = '2024-01-01T00:00:15.000Z';
  Object.assign(run, { startedAt, completedAt });
  msg.items.unshift(
    { type: 'dynamic_tool', title: 'bash', text: 'secret', runId: 'untrusted' },
    { type: 'dynamic_tool', title: 'eval', text: 'secret', runId: run.runId },
    { type: 'dynamic_tool', title: 'secret', text: 'secret', runId: run.runId },
    { type: 'file_change', title: 'secret', runId: run.runId }
  );
  msg.hasMore = true;
  f.msg(1).items[0].textTruncated = true;
  e.observe([f.notice(0), f.notice(1)].join('\n'));
  await e.execute(advance);
  const r = f.journal.read().runs[0];
  expect(r.jobs.map((j) => j.state)).toEqual(['completed', 'review', 'pending']);
  expect(r.jobs[0].execution).toEqual({
    start: startedAt,
    end: completedAt,
    model,
    partial: true,
    tools: ['eval', 'other', 'file'],
  });
  expect(JSON.stringify(r)).not.toContain('secret');
  expect(f.call('t3_thread_read').map((i) => i.view)).toEqual(['activity', 'activity']);
  expect(f.receipts).toHaveLength(2);
  await e.execute(advance);
  expect(f.call('t3_thread_read')).toHaveLength(2);
});
test('saved graph opt-in is isolated from its template and later forks', async () => {
  const f = fixture(),
    e = f.engine;
  await e.execute({ action: 'save', name: 'template', definition: def });
  const go = { action: 'run_saved', name: 'template', key: 'job1' };
  expect((await e.execute({ ...go, panel: true })).panel_enabled).toBeTrue();
  expect(await e.execute({ ...go, key: 'job2' })).not.toHaveProperty('panel_enabled');
  expect(f.journal.read().saved[0]).not.toHaveProperty('panel');
});
