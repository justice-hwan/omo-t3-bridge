import { test, expect } from 'bun:test';
import routing, { nestedStartupDelay, activateDelegation, DelegationWake, withT3Routing } from './bridge';

const host = '/tmp/t3 app/pi-t3-mcp-extension.ts',
  self = '/tmp/OmO Bridge.ts';
const names = ['orchestrator_capabilities', 'delegate_task', 'task_cancel'].map((n) => 'mcp__t3-code__' + n);
const env = { T3CODE_THREAD_ID: 'example', T3_PI_MCP_EXTENSION_PATH: host };
const rpc = ['--mode', 'rpc', '--extension', host];
function fixture() {
  const registered = [...names, 'mcp__t3-code__preview_open', 'mcp__t3_code__delegate_task'].map((name) => ({
    name,
    sourceInfo: { path: host },
  }));
  const state = { tools: ['read', 'eval', 'task'], sets: 0 };
  const events = new Map<string, Function>();
  return {
    state,
    registered,
    hooks: events,
    on: (k: string, f: Function) => {
      events.set(k, f);
    },
    getAllTools: () => registered,
    getActiveTools: () => [...state.tools],
    setActiveTools: (tools: string[]) => {
      state.sets++;
      state.tools = tools;
    },
  };
}
test('only real T3 RPC launches with host extension receive the extra extension once', () => {
  expect(withT3Routing(rpc, {}, self)).toEqual(rpc);
  expect(withT3Routing(rpc, { T3CODE_THREAD_ID: 'x' }, self)).toEqual(rpc);
  expect(withT3Routing(rpc, { ...env, T3_PI_MCP_EXTENSION_PATH: '/other' }, self)).toEqual(rpc);
  const once = withT3Routing(rpc, env, self);
  expect(once).toEqual([...rpc, '--extension', self]);
  expect(withT3Routing(once, env, self)).toEqual(once);
  expect(withT3Routing(['--mode=rpc', '-e=' + host], env, self).at(-1)).toBe(self);
  for (const f of ['--tools', '-t', '-xt', '--exclude-tools=x', '--no-tools', '-nt', '--no-extensions']) {
    expect(withT3Routing([...rpc, f], env, self)).toEqual([...rpc, f]);
  }
});
test('keeps unrelated loadout, only adds canonical T3 tools, and handles loss after the first answer', () => {
  const pi = fixture();
  expect(activateDelegation(pi, host)).toBeTrue();
  expect(pi.state.tools).toEqual(['read', 'eval', 'task', ...names]);
  expect(activateDelegation(pi, host)).toBeTrue();
  expect(pi.state.sets).toBe(1);
  pi.state.tools = ['read', 'eval'];
  expect(activateDelegation(pi, host)).toBeTrue();
  expect(pi.state.tools).toEqual(['read', 'eval', ...names]);
  expect(pi.state.sets).toBe(2);
});
test('does not claim an untrusted, shadowed, missing or rejected pair', () => {
  for (const op of ['path', 'duplicate', 'missing', 'restricted']) {
    const pi = fixture();
    if (op === 'path') pi.registered[1].sourceInfo.path = '/project';
    if (op === 'duplicate') pi.registered.push(pi.registered[1]);
    if (op === 'missing') pi.registered.shift();
    if (op === 'restricted') pi.setActiveTools = () => {};
    expect(activateDelegation(pi, host)).toBeFalse();
    expect(pi.state.tools).toEqual(['read', 'eval', 'task']);
  }
});
test('recovers on turn events and keeps existing instructions, including after restore', () => {
  const pi = fixture();
  const old = [process.env.T3_PI_MCP_EXTENSION_PATH, process.env.T3CODE_THREAD_ID];
  try {
    Object.assign(process.env, env);
    routing(pi);
    for (const phase of [
      'session_start',
      'session_tree',
      'model_select',
      'message_end',
      'tool_call',
      'turn_start',
    ]) {
      pi.state.tools = ['read', 'eval'];
      pi.hooks.get(phase)!();
      expect(pi.state.tools).toEqual(['read', 'eval', ...names]);
    }
    const sections: Record<string, string> = { t3_code_orchestration: 'normal' };
    pi.hooks.get('before_agent_start')!({ systemPrompt: 'base', systemPromptOptions: { sections } });
    expect(sections.t3_code_orchestration).toBe('normal');
    expect(sections.t3_omo_bridge).toContain('delegate_task');
    pi.registered.length = 0;
    const o = pi.hooks.get('before_agent_start')!({ systemPrompt: 'base' });
    expect(o.systemPrompt.startsWith('base')).toBeTrue();
    expect(o.systemPrompt).toContain('do not substitute');
  } finally {
    Object.keys(env).forEach((k) => {
      const val = old[k === 'T3_PI_MCP_EXTENSION_PATH' ? 0 : 1];
      if (val === undefined) delete process.env[k];
      else process.env[k] = val;
    });
  }
});

function receipt(n: number, change: Record<string, unknown> = {}) {
  return {
    toolName: names[1],
    details: { server: 't3-code', tool: 'delegate_task' },
    isError: false,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          taskId: 'node:delegated-task:t' + n,
          childThreadId: 'thread:delegated-task:t' + n,
          next: 'Completion wakes this thread. Do not wait on it or poll it.',
          status: 'starting',
          ...change,
        }),
      },
    ],
  };
}
function report(n: number, state = 'completed', child = n) {
  return (
    'Delegated task node:delegated-task:t' +
    n +
    ' (T3 작업 ' +
    n +
    ') in child thread thread:delegated-task:t' +
    child +
    ' [' +
    state +
    ']:\nresult ' +
    n
  );
}
test('reconciles T3 wake receipts, duplicates and several completion messages delivered together', () => {
  const events: number[] = [];
  const tracker = new DelegationWake((n) => events.push(n));
  for (let i = 0; i < 12; i++) tracker.result(receipt(i));
  tracker.result(receipt(5));
  tracker.received(report(1, 'completed', 2));
  tracker.received(report(4, 'running'));
  tracker.received(report(0));
  tracker.received(report(0));
  tracker.received(Array.from({ length: 9 }, (_, i) => report(i + 1)).join('\n\n'));
  tracker.received(report(10, 'failed') + '\n\n' + report(11, 'cancelled'));
  tracker.clear();
  expect(events).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 11, 2, 0]);
});
test('only successful T3 calls promising a wake count, and reset cannot leak into another session', () => {
  const events: number[] = [];
  const tracker = new DelegationWake((n) => events.push(n));
  tracker.result({ ...receipt(0), toolName: 'eval' });
  tracker.result({ ...receipt(1), isError: true });
  tracker.result({ ...receipt(2), details: { server: 'other', tool: 'delegate_task' } });
  tracker.result(receipt(3, { status: 'completed' }));
  tracker.result(receipt(4, { next: 'Please answer the question.' }));
  tracker.result({ ...receipt(5), content: [{ type: 'text', text: 'truncated' }] });
  tracker.result(receipt(6, { childThreadId: null }));
  tracker.result(receipt(7));
  tracker.clear();
  tracker.received(report(7));
  expect(events).toEqual([1, 0]);
});

test('a terminal stop receipt clears just the corresponding wake even without a T3 message', () => {
  const events: number[] = [];
  const wake = new DelegationWake((n) => events.push(n));
  wake.result(receipt(1));
  wake.result(receipt(2));
  wake.settled('node:delegated-task:t1', 'thread:delegated-task:t2');
  wake.settled('node:delegated-task:t1', 'thread:delegated-task:t1');
  wake.received(report(1, 'interrupted'));
  wake.received(report(2));
  expect(events).toEqual([1, 2, 1, 0]);
});

test('only cold nested T3 calls wait for startup discovery, without reissuing calls', () => {
  const ev = {
    toolName: 'eval',
    input: { code: 'await tool["mcp__t3-code__orchestrator_capabilities"]({})' },
  };
  expect(nestedStartupDelay(ev, 800, 100)).toBe(700);
  expect(nestedStartupDelay(ev, 800, 800)).toBe(0);
  expect(nestedStartupDelay(ev, 800, 901)).toBe(0);
  expect(nestedStartupDelay({ ...ev, toolName: 'read' }, 800, 90)).toBe(0);
  expect(nestedStartupDelay({ toolName: 'eval', input: { code: 'print(21*2)' } }, 800, 90)).toBe(0);
  expect(nestedStartupDelay({ toolName: 'eval', input: null }, 800, 90)).toBe(0);
  expect(nestedStartupDelay(undefined, 800, 90)).toBe(0);
});
