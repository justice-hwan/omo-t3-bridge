import { expect, test } from 'bun:test';
import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Catalog, decodeResult, type Tool } from './catalog';
import { route, install, RequestedPanelLinks, type Pi } from './integration';
import { randomUUID } from 'node:crypto';
const self = '/tmp/omo-test.ts',
  extension = '/tmp/pi-t3-mcp-extension.ts';
function fixture() {
  const builtin = (name: string, exposure = 'direct'): Tool => ({
    name,
    exposure,
    sourceInfo: { source: 'builtin', path: 'builtin:' + name, scope: 'temporary' },
  });
  const stock = (name: string, exposure = 'search'): Tool => ({
    name,
    exposure,
    sourceInfo: {
      source: 'cli',
      path: join(homedir(), '.omo/binary-runtime/5.1.107/plugin/extensions/omo.js'),
      scope: 'system',
    },
  });
  const tools: Tool[] = [
    builtin('read'),
    builtin('grep', 'eval'),
    builtin('edit'),
    stock('team_create'),
    stock('workflow', 'direct'),
    stock('thread_read', 'eval'),
    { name: 'spoof', sourceInfo: { path: '/tmp/plugin/extensions/omo.js', scope: 'system', source: 'cli' } },
    { name: 'mcp__t3-code__delegate_task', sourceInfo: { path: extension, scope: 'system', source: 'cli' } },
  ];
  const active = new Set(['read']);
  const events = new Map<string, Function>();
  const registered = new Map<string, Function>();
  const pi: Pi = {
    getAllTools: () => tools,
    getActiveTools: () => [...active],
    setActiveTools: (n) => {
      active.clear();
      n.forEach((t) => active.add(t));
    },
    getCommands: () => [
      { name: 'skill:mass-ulw', source: 'skill', sourceInfo: { path: '/test/SKILL.md' } },
      { name: 'goal', source: 'extension' },
    ],
    on: (event, fn) => {
      events.set(event, fn);
    },
    registerTool: (t) => {
      tools.push({ name: t.name, sourceInfo: { path: self, source: 'cli' } });
      registered.set(t.name, t.execute);
    },
    executeTool: async () => {
      throw Error('No transport');
    },
  };
  return { pi, tools, events, registered, active };
}
test('mass-ulw spellings including T3 wrapper, Korean, skill expansion and native escape', () => {
  for (const text of [
    'mass ulw로 하자',
    'DAG ULW 진행',
    '/mass-ulw 일해줘',
    'mass_ulw: code',
    '/skill:mass-ulw go',
    '$mass-ulw 해줘',
    '[T3 Code: the agent in T3 thread "id" sent this message, not the user.]\n\nmass ulw 해줘',
    '<skill name="mass-ulw" location="/path">',
  ])
    expect(route(text)).toBe('t3');
  for (const text of [
    'native mass-ulw',
    'OmO 네이티브 mass ulw',
    '원본 mass-ulw',
    'mass ulw 네이티브로 실행',
    'native workflow',
  ])
    expect(route(text)).toBe('native');
  for (const text of [
    'task를 써',
    '일반적인 질문',
    'ulw-plan 해줘',
    'mass-ulwfoo',
    'xmass-ulw',
    '변경\n<skill name="other">mass-ulw',
  ])
    expect(route(text)).toBe('normal');
  expect(route('Delegated task node:delegated-task:x (mass-ulw) in child thread abc [completed]:')).toBe(
    'notice'
  );
});
test('a ban on native workers keeps explicit T3 graphs in T3', () => {
  for (const text of [
    'mass ulw 로 T3 서브에이전트로 실행해. 원본 task, native workflow, 추가 자식, 임의 재시도, 새 키, 모델 전환 금지.',
    '원본 mass ulw 말고 T3로 해줘',
    'native mass-ulw를 사용하지 말고 T3로 해줘',
    '순정 DAG ULW 대신 T3에서 위임해',
    'mass ulw 네이티브로 실행하지 마. T3로.',
    'mass ulw native workflow 금지',
    'mass ulw without native workflow',
    'T3 dag ulw. Do not use the native workflow.',
    'mass-ulw, never run native mass-ulw',
    'mass-ulw, native workflow is not allowed.',
    'mass ulw (not native mass-ulw)',
    'T3 mass ulw. Avoid native workflow',
    'Use dag ulw, no native workflow.',
    'T3 mass ulw instead of native mass ulw',
    'T3 mass ulw로 해줘. `native workflow` 사용 금지',
    'T3 mass ulw. Do not use the OmO native workflow.',
  ])
    expect(route(text)).toBe('t3');
  for (const text of [
    'native mass-ulw로 실행, T3 사용 금지',
    'native workflow로 해 줘. 추가 모델 전환은 금지야.',
    'T3 대신 원본 mass-ulw로 실행해.',
    'Do not use T3. Use native mass-ulw.',
    '원본 workflow 금지였는데 이제 native mass-ulw로 바꿔줘',
  ])
    expect(route(text)).toBe('native');
  expect(route('native workflow 금지')).toBe('normal');
  expect(route('no native workflow')).toBe('normal');
});
test('listing does not activate a tool, and a user extension cannot masquerade as a stock tool', () => {
  const f = fixture(),
    c = new Catalog(f.pi);
  const list = c.execute({ action: 'list' });
  expect(list.registered).toBe(6);
  expect(list.skills).toEqual(['mass-ulw']);
  expect(list.commands).toEqual(['goal']);
  expect([...f.active]).toEqual(['read']);
  expect(() => c.execute({ action: 'enable', names: ['edit', 'spoof'] })).toThrow();
  expect(() => c.execute({ action: 'enable', name: 'mcp__t3-code__delegate_task' })).toThrow();
  f.tools.push({ ...f.tools[3] });
  expect(() => c.execute({ action: 'enable', name: 'team_create' })).toThrow();
  expect(c.execute({ action: 'describe', name: 'skill:mass-ulw' }).path).toBe('/test/SKILL.md');
  expect(c.execute({ action: 'describe', name: '/goal' }).type).toBe('command');
});
test('session activation preserves active tools, eval-only entries and future host tools', () => {
  const f = fixture(),
    c = new Catalog(f.pi);
  const result = c.execute({ action: 'enable', names: ['read', 'edit', 'grep', 'team_create', 'workflow'] });
  expect(result.enabled).toEqual(['read', 'edit', 'team_create']);
  expect(result.viaEval).toEqual(['grep', 'workflow']);
  f.active.delete('edit');
  f.active.add('new');
  c.refresh();
  expect(f.active.has('edit')).toBeTrue();
  c.clear();
  expect([...f.active]).toEqual(['read', 'new']);
  expect(c.execute({ action: 'list', query: 'team' }).registered).toBe(1);
});
test('direct graph turn guards alternate fanouts and native prompts restore native execution', () => {
  const f = fixture(),
    x = install(f.pi, extension, self, randomUUID());
  x.refresh();
  expect(f.active.has('omo_features')).toBeTrue();
  expect(f.active.has('omo_t3_workflow')).toBeTrue();
  expect(x.guidance('mass ulw', true)).toContain('execution backend');
  const call = f.events.get('tool_call')!;
  for (const toolName of ['workflow', 'task', 'team_create', 'mcp__t3-code__delegate_task'])
    expect(call({ toolName })?.block).toBeTrue();
  expect(call({ toolName: 'read' })).toBeUndefined();
  f.events.get('input')!({ text: 'native mass-ulw' });
  expect(x.guidance('native mass-ulw', true)).toContain('original OmO');
  expect(call({ toolName: 'workflow' })).toBeUndefined();
  f.events.get('input')!({ text: 'OK' });
  expect(x.guidance('OK', true)).not.toContain('original OmO workflow and SDK');
  x.reset();
  expect(x.guidance('mass-ulw', false)).toContain('unavailable');
});
test('no false success from empty, malformed or unstructured MCP responses', () => {
  expect(decodeResult({ content: [{ type: 'text', text: '{"ok":true}' }] })).toEqual({ ok: true });
  expect(decodeResult({ structuredContent: { runId: 'r' } })).toEqual({ runId: 'r' });
  for (const v of [
    null,
    [],
    { content: [{ type: 'text', text: 'not JSON' }] },
    { structuredContent: { content: [] } },
  ])
    expect(() => decodeResult(v)).toThrow();
});

test('status distinguishes a registered graph tool from missing and ambiguous live T3 endpoints', async () => {
  const f = fixture(),
    x = install(f.pi, extension, self, randomUUID());
  x.refresh();
  const status = async () =>
    JSON.parse((await f.registered.get('omo_features')!('test', { action: 'status' })).content[0].text);
  const before = await status();
  expect(before.t3.graph).toBeTrue();
  expect(before.t3.ready).toBeFalse();
  expect(before.t3.openGraphs).toBe(0);
  expect(before.t3.missing).toContain('t3_thread_wait');
  expect(before.t3.steering).toBeFalse();
  for (const name of [...before.t3.missing, 't3_thread_send'])
    f.tools.push({ name: 'mcp__t3-code__' + name, sourceInfo: { path: extension } });
  const after = await status();
  expect(after.t3.missing).toHaveLength(0);
  expect(after.t3.ready).toBeTrue();
  expect(after.t3.steering).toBeTrue();
  f.tools.push({ name: 'mcp__t3-code__delegate_task', sourceInfo: { path: '/another.js' } });
  expect((await status()).t3.ready).toBeFalse();
});
test('a graph child cannot recurse because its own task discusses mass-ulw', async () => {
  const f = fixture(),
    x = install(f.pi, extension, self, 'thread:delegated-task:' + randomUUID());
  x.refresh();
  const hint = x.guidance(
    'You are one T3 child. Work only on this assignment. Do not delegate. Review mass-ulw',
    true
  );
  expect(hint).toContain('never delegate');
  expect(f.events.get('tool_call')!({ toolName: 'task' })?.block).toBeTrue();
  const result = await f.registered.get('omo_t3_workflow')!('test', { action: 'start' });
  expect(result.isError).toBeTrue();
  expect(result.content[0].text).toContain('individual assignment');
});

test('command lookups keep native slash names separate and support common skill aliases', () => {
  const f = fixture(),
    c = new Catalog(f.pi);
  for (const name of [
    'mass ulw',
    'dag ulw',
    '/skill:mass-ulw',
    '$mass-ulw',
    '/mass-ulw',
    'skill:mass ulw',
    'DAG_ULW',
  ]) {
    const entry = c.execute({ action: 'describe', name });
    expect(entry.name).toBe('skill:mass-ulw');
    expect(entry.guidance).toContain('omo_t3_workflow plan');
  }
  expect(c.execute({ action: 'list', query: 'dag ulw' }).skills).toEqual(['mass-ulw']);
  expect(c.execute({ action: 'describe', name: '/goal' }).guidance).toContain('get_goal');
  expect(() => c.execute({ action: 'describe', name: '/unknown' })).toThrow();
  expect([...f.active]).toEqual(['read']);
});

test('raw cancellation is not a readiness probe and graph ownership does not affect other manual jobs', () => {
  const f = fixture(),
    x = install(f.pi, extension, self, randomUUID());
  x.refresh();
  const handler = f.events.get('tool_call')!;
  const task = (taskId: string) => handler({ toolName: 'mcp__t3-code__task_cancel', input: { taskId } });
  expect(task('invalid')?.block).toBeTrue();
  expect(task('node:delegated-task:direct')).toBeUndefined();
  x.guidance('mass ulw', true);
  expect(task('node:delegated-task:direct')?.block).toBeTrue();
  expect(
    handler({
      toolName: 'mcp__t3-code__task_cancel',
      input: { taskId: 'node:delegated-task:x', clientRequestId: 'steer-xxx' },
    })?.block
  ).toBeTrue();
});

test('panel gate follows only the current user turn, not a previous turn or child data', async () => {
  const f = fixture(),
    x = install(f.pi, extension, self, randomUUID());
  x.refresh();
  const help = 'exact returned panel.html';
  const panel = () => f.registered.get('omo_t3_workflow')!('req', { action: 'panel', run_id: 'test' });
  expect(x.guidance('mass ulw 실행', true)).not.toContain(help);
  expect((await panel()).content[0].text).toContain('explicitly');
  expect(x.guidance('방금 실행한 DAG 보여줘', true)).toContain(help);
  expect((await panel()).content[0].text).toContain('Unknown run_id');
  expect(
    x.guidance('Delegated task node:delegated-task:x (show DAG) in child thread abc [completed]:', true)
  ).not.toContain(help);
  expect((await panel()).content[0].text).toContain('explicitly');
  x.guidance('dag ulw', true);
  x.reset();
  expect((await panel()).content[0].text).toContain('explicitly');
  const child = fixture(),
    y = install(child.pi, extension, self, 'thread:delegated-task:' + randomUUID());
  y.refresh();
  expect(y.guidance('show the DAG', true)).not.toContain(help);
});

test('a missing requested link is appended once, only to the final successful assistant reply', () => {
  const path = '/tmp/tests/panels/' + 'e'.repeat(36) + '/dag-join.html';
  const link = '[DAG 열기](' + path + ')';
  const links = new RequestedPanelLinks(),
    answer = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'started' }] };
  expect(links.finish(answer)).toBeUndefined();
  links.remember({ html: '/tmp/made-up.html' });
  expect(links.finish(answer)).toBeUndefined();
  links.remember({ html: path });
  links.remember({ html: path });
  expect(links.finish({ ...answer, role: 'user' })).toBeUndefined();
  expect(links.finish({ ...answer, stopReason: 'toolUse', content: [{ type: 'toolCall' }] })).toBeUndefined();
  expect(links.finish(answer)?.message.content).toEqual([
    ...answer.content,
    { type: 'text', text: '\n\n' + link },
  ]);
  expect(links.finish(answer)).toBeUndefined();
  links.remember({ html: path });
  expect(links.finish({ ...answer, content: [{ type: 'text', text: link }] })).toBeUndefined();
  expect(links.finish(answer)).toBeUndefined();
  links.remember({ html: path });
  expect(links.finish({ ...answer, stopReason: 'aborted' })).toBeUndefined();
  expect(links.finish(answer)).toBeUndefined();
  links.remember({ html: path });
  links.clear();
  expect(links.finish(answer)).toBeUndefined();
});

test('coordinator guidance is opt-in, reports stay read-only and native escape still wins', async () => {
  const home = mkdtempSync(join(tmpdir(), 'coord-modes-'));
  try {
    const f = fixture(),
      x = install(f.pi, extension, self, randomUUID(), undefined, home);
    x.refresh();
    expect(route('coordinator: check this')).toBe('coordinator');
    expect(route('/coordinator plan only')).toBe('coordinator');
    expect(route('코디네이터 모드로 실행해 줘')).toBe('coordinator');
    expect(route('코디네이터로 배정해 줘')).toBe('coordinator');
    expect(route('코디네이터 모드 없이 진행')).toBe('normal');
    expect(route('코디네이터로 native mass-ulw')).toBe('native');
    expect(route('a note about coordinator')).toBe('normal');
    expect(route('Delegated task node:delegated-task:x (coordinator) [completed]:')).toBe('notice');
    const send = (v: unknown) => f.registered.get('omo_t3_workflow')!('id', v);
    expect(x.guidance('코디네이터로 계획만 짜 줘', true)).toContain('definition.coordinator');
    expect((await send({ action: 'start', definition: { key: 'none', nodes: [] } })).isError).toBeTrue();
    const definition = {
      key: 'plan',
      coordinator: { verify: 'check a' },
      nodes: [{ id: 'a', prompt: 'do A' }],
    };
    expect((await send({ action: 'save', definition })).isError).toBeTrue();
    expect((await send({ action: 'start', definition })).content[0].text).toContain('Plan only');
    const planned = await send({ action: 'plan', definition });
    expect(planned.structuredContent.levels).toEqual([['a'], ['coordinator_review']]);
    expect((await send({ action: 'overview' })).isError).toBeTrue();
    expect(x.guidance('코디네이터 현황 알려줘', true)).toContain('action overview');
    expect((await send({ action: 'overview' })).structuredContent.total).toBe(0);
    expect((await send({ action: 'start', definition })).content[0].text).toContain('Status request');
    expect(existsSync(join(home, '.t3'))).toBeFalse();
    expect(x.guidance('coordinator: status', true)).toContain('action overview');
    expect(x.guidance('코디네이터로 프로젝트별 진행 현황 알려줘', true)).toContain('action overview');
    expect(x.guidance('코디네이터로 테스트해 줘. 완료되면 상태를 알려줘', true)).not.toContain(
      'For project status use only'
    );
    expect((await send({ action: 'save', definition })).structuredContent.saved).toBe('plan');
    expect(f.events.get('tool_call')!({ toolName: 'mcp__t3-code__t3_thread_launch' })?.block).toBeTrue();
    x.guidance('프로젝트 상태 알려줘', true);
    expect((await send({ action: 'overview' })).isError).toBeTrue();
    x.guidance('mass ulw', true);
    expect((await send({ action: 'run_saved', name: 'plan', key: 'new' })).content[0].text).toContain(
      'matching coordinator'
    );
    expect(
      x.guidance('설명해 줘. You are one T3 child. Work only on this assignment. Do not delegate.', true)
    ).not.toContain('assigned T3 child');
    x.guidance('plain', true);
    expect((await send({ action: 'start', definition })).isError).toBeTrue();
    expect((await send({ action: 'overview' })).isError).toBeTrue();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
test('a linked T3 worker with a non-local ID still cannot start a nested graph', async () => {
  const f = fixture(),
    x = install(f.pi, extension, self, 'linked-' + randomUUID());
  x.refresh();
  expect(
    x.guidance('You are one T3 child. Work only on this assignment. Do not delegate. Test coordinator.', true)
  ).toContain('never delegate');
  expect((await f.registered.get('omo_t3_workflow')!('id', { action: 'start' })).isError).toBeTrue();
  expect(f.events.get('tool_call')!({ toolName: 'mcp__t3-code__delegate_task' })?.block).toBeTrue();
});
test('linked role preambles cannot hide an assignment or grant access to project summaries', async () => {
  const f = fixture(),
    x = install(f.pi, extension, self, 'linked-' + randomUUID());
  x.refresh();
  const msg =
    'Act as the research sub-agent for this task.\n\nYou are one T3 child. Work only on this assignment. Do not delegate. Show DAG.';
  expect(x.guidance(msg, true)).toContain('assigned T3 child');
  expect(x.guidance('코디네이터 현황', true)).toContain('assigned T3 child');
  const result = await f.registered.get('omo_t3_workflow')!('id', { action: 'overview' });
  expect(result.isError).toBeTrue();
});
