import { expect, test } from 'bun:test';
import { Projection } from './bridge';

function tasks(...items: readonly unknown[]) {
  return JSON.stringify({ type: 'extension_event', name: 'omo.task.updated', data: { tasks: items } });
}

const a = { task_id: 'st_1', task_summary: 'A', status: 'running', model: 'provider/model' };
const b = { ...a, task_id: 'st_2', task_summary: 'B' };

test('preserves unrelated RPC frames, including invalid input', () => {
  const bridge = new Projection();
  for (const line of ['{', '{"type":"response","success":true}', '{"type":"extension_event","name":"other"}']) {
    expect(bridge.translate(line)).toEqual([line]);
  }
});

test('parallel tasks keep distinct Pi identities and return one result each', () => {
  const bridge = new Projection();
  bridge.translate('{"type":"agent_start"}');
  const initial = bridge.translate(tasks(a, b)).map(line => JSON.parse(line));
  expect(initial.map(x => x.type)).toEqual(['tool_execution_start', 'tool_execution_update', 'tool_execution_start', 'tool_execution_update']);
  expect(initial[1].toolName).toBe('subagent');
  expect(initial[1].partialResult.details.results[0]).toMatchObject({ agent: 'A', model: a.model, finished: false });
  expect(initial[1].toolCallId).not.toBe(initial[3].toolCallId);
  expect(bridge.translate(tasks(b, a))).toEqual([]);
  const finished = tasks({ ...b, status: 'failed', error_message: 'problem' }, { ...a, status: 'completed', final_response: 'OK' });
  const ends = bridge.translate(finished).map(line => JSON.parse(line));
  expect(ends.map(x => x.toolCallId)).toEqual([initial[3].toolCallId, initial[1].toolCallId]);
  expect(ends[0].result.details.results[0]).toMatchObject({ stopReason: 'error', errorMessage: 'problem', exitCode: 1 });
  expect(ends[1].result.details.results[0].messages[0].content[0].text).toBe('OK');
  expect(bridge.translate(finished)).toEqual([]);
});

test('resume ignores historical completions and reports active cancellations', () => {
  const bridge = new Projection();
  bridge.translate('{"type":"agent_start"}');
  expect(bridge.translate(tasks({ ...a, status: 'completed', created_at: '2000-01-01' }))).toEqual([]);
  bridge.translate(tasks(b));
  const ends = bridge.translate(tasks({ ...b, status: 'cancelled' })).map(line => JSON.parse(line));
  expect(ends[0].result.details.results[0].stopReason).toBe('aborted');
});

test('model changes use the selected provider and model on the same Pi task', () => {
  const bridge = new Projection();
  bridge.translate('{"type":"agent_start"}');
  const initial = bridge.translate(tasks(a)).map(line => JSON.parse(line));
  const next = bridge.translate(tasks({ ...a, effective_model: { display: 'provider/fallback' } }));
  expect(next.map(line => JSON.parse(line))).toMatchObject([{
    toolCallId: initial[0].toolCallId, type: 'tool_execution_update',
    partialResult: { details: { results: [{ model: 'provider/fallback' }] } },
  }]);
});

function start() {
  const p = new Projection();
  p.translate('{"type":"agent_start"}');
  return p;
}

function events(p: Projection, ...items: unknown[]) {
  return p.translate(tasks(...items)).map(line => JSON.parse(line));
}

test('native error, lost, cancelled and interrupted all close an active worker', () => {
  for (const [status, reason] of [['error','error'], ['lost','error'], ['cancelled','aborted'], ['interrupted','aborted']]) {
    const p = start();
    events(p, a);
    const failed = {...a, status, failure_reason: 'test error'};
    const ends = events(p, failed);
    expect(ends).toHaveLength(1);
    expect(ends[0].isError).toBe(reason === 'error');
    expect(ends[0].result.details.results[0]).toMatchObject({
      stopReason: reason, errorMessage: 'test error', finished: true,
    });
    expect(events(p, failed)).toHaveLength(0);
  }
});

test('zero tool calls are disclosed without inventing task failure or removing the reply', () => {
  const p = start();
  events(p, a, b);
  const ends = events(p,
    {...a, status:'completed', run_stats:{tool_calls:0}, final_response:'I will inspect it.'},
    {...b, status:'completed', run_stats:{tool_calls:2}, final_response:'success'},
  );
  const result = ends[0].result.details.results[0];
  expect(result.stopReason).toBe('stop');
  expect(result.agent).toContain('도구 0회');
  expect(result.messages[0].content[0].text).toContain('I will inspect it.');
  expect(ends[1].result.details.results[0].agent).toBe('B');
});

test('running progress includes the current tool and meaningful waiting status', () => {
  const p = start();
  const live = {...a,live_progress:{current_tool:'read',tool_calls:2}};
  const first = events(p,live);
  expect(first[1].partialResult.details.results[0].messages[0].content[0].text).toContain('read');
  const input = events(p,{...live,awaiting_input:{explanation:'approval needed'}});
  expect(input[0].partialResult.details.results[0].messages[0].content[0].text).toContain('approval needed');
});

test('a stale snapshot does not reopen a completed task, a later resume can', () => {
  const p = start();
  const prior = {...a,updated_at:'2026-01-01T00:00:01Z'};
  events(p,prior);
  events(p,{...a,status:'completed',updated_at:'2026-01-01T00:00:02Z'});
  expect(events(p,prior)).toHaveLength(0);
  const resumed = events(p,{...a,updated_at:'2026-01-01T00:00:03Z'});
  expect(resumed[0].type).toBe('tool_execution_start');
  expect(events(p,{...a,status:'completed',updated_at:'2026-01-01T00:00:02Z'})).toHaveLength(0);
  expect(events(p,{...a,status:'completed',updated_at:'2026-01-01T00:00:04Z'})).toHaveLength(1);
});

test('a coalesced short task reports once, including an empty-response warning', () => {
  const p = start();
  const instant = {...a,status:'completed',created_at:new Date().toISOString(),run_stats:{tool_calls:1}};
  const results = events(p,instant);
  expect(results.map(e=>e.type)).toEqual(['tool_execution_start','tool_execution_end']);
  expect(results[1].result.details.results[0].messages[0].content[0].text).toContain('최종 응답 없음');
  expect(events(p,instant)).toHaveLength(0);
});

const settle = '{"type":"agent_settled","aborted":false}';
test('defers an early settle through both DAG waves and releases it exactly once',()=>{
  const p=start();
  events(p,a,b);
  expect(p.translate(settle)).toEqual([]);
  expect(p.holding).toBe(true);
  const arbitrary='{"type":"response","command":"get_state","success":true}';
  expect(p.translate(arbitrary)).toEqual([arbitrary]);
  const end=events(p,{...a,status:'completed'},{...b,status:'completed'});
  expect(end.length).toBe(2);
  expect(p.activeCount).toBe(0);
  const join={...a,task_id:'st_join',task_summary:'Join'};
  expect(events(p,join)).toHaveLength(2);
  expect(p.activeCount).toBe(1);
  expect(events(p,{...join,status:'completed',final_response:'merged'})).toHaveLength(1);
  expect(p.release()).toEqual([settle]);
  expect(p.release()).toEqual([]);
});

test('wake, interrupt and user interaction do not get stuck behind workers',()=>{
  for (const e of [{type:'agent_start'},{type:'response',command:'abort'},{type:'extension_ui_request',method:'confirm'}]) {
    const p=start();
    events(p,a);
    p.translate(settle);
    const line=JSON.stringify(e);
    expect(p.translate(line)).toEqual([settle,line]);
    expect(p.holding).toBe(false);
  }
  const p=start();
  events(p,a);
  const abort='{"type":"agent_settled","aborted":true}';
  expect(p.translate(abort)).toEqual([abort]);
  expect(p.holding).toBe(false);
});

test('normal chat and workers awaiting input settle immediately',()=>{
  const p=start();
  expect(p.translate(settle)).toEqual([settle]);
  events(p,a);
  p.translate(settle);
  const question=events(p,{...a,awaiting_input:{explanation:'Need input'}});
  expect(question.at(-1).type).toBe('agent_settled');
  expect(p.holding).toBe(false);
});
