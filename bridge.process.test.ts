import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Real Bun wrapper + isolated fixture binary. Never load user credentials in these tests.
function simulate(
  args: string[],
  mock: string,
  input = '',
  prepare?: (dir: string) => Record<string, string>
) {
  const dir = mkdtempSync(join(tmpdir(), 'omo-rpc-fixture-'));
  try {
    const bin = join(dir, '.local/bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'omo'), '#!' + process.execPath + '\n' + mock, { mode: 0o700 });
    return spawnSync(process.execPath, [join(import.meta.dir, 'bridge.ts'), ...args], {
      env: { HOME: dir, PATH: '/usr/bin:/bin', SENPI_RPC_CLIENT_CAPABILITIES: 'existing', ...prepare?.(dir) },
      cwd: dir,
      encoding: 'utf8',
      input,
      timeout: 8000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('uses only the Bridge server for routed T3 RPC and respects explicit tool choices', () => {
  const setup = (home: string) => {
    const share = join(home, '.local/share/omo-t3-bridge');
    for (const path of ['typescript-5.3.0/bin/typescript-language-server', 'bin/ast-grep']) {
      const target = join(share, path);
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    }
    return { T3CODE_THREAD_ID: 'test-parent', T3_PI_MCP_EXTENSION_PATH: 'test-host.ts' };
  };
  const flags = ['--mode', 'rpc', '--extension', 'test-host.ts'];
  const report = String.raw`
    const e=process.env;
    console.log(JSON.stringify({path:e.PATH,daemon:e.OMO_LSP_DAEMON_DIR,ast:e.OMO_AST_GREP_SG_PATH})
      .replaceAll(e.HOME+'/.local/share/omo-t3-bridge','@'));
  `;
  const routed = simulate(flags, report, '', setup);
  expect(routed.status).toBe(0);
  expect(JSON.parse(routed.stdout)).toEqual({
    path: '@/typescript-5.3.0/bin:/usr/bin:/bin:@/bin',
    daemon: '@/lsp-daemon-5.3.0',
    ast: '@/bin/ast-grep',
  });
  const direct = simulate(['--mode', 'rpc'], report, '', setup);
  expect(JSON.parse(direct.stdout)).toEqual({ path: '/usr/bin:/bin' });
  const explicit = simulate(flags, report, '', (home) => ({
    ...setup(home),
    OMO_LSP_DAEMON_DIR: '/my-daemon',
    OMO_AST_GREP_SG_PATH: '/my-search',
  }));
  expect(JSON.parse(explicit.stdout)).toEqual({
    path: '/usr/bin:/bin',
    daemon: '/my-daemon',
    ast: '/my-search',
  });
});

test('wrapper preserves stdin, argv, capabilities, Unicode, stderr and exit code', () => {
  const r = simulate(
    ['--mode', 'rpc', '--session', 'space 한글.jsonl'],
    `
    console.log(JSON.stringify({type:'response',input:await Bun.stdin.text(),args:Bun.argv.slice(2),cap:process.env.SENPI_RPC_CLIENT_CAPABILITIES}));
    console.error('diagnostic');
    process.exitCode=7;`,
    '한글 🐳\n'
  );
  expect(r.status).toBe(7);
  expect(r.stderr.trim()).toBe('diagnostic');
  expect(JSON.parse(r.stdout)).toEqual({
    type: 'response',
    input: '한글 🐳\n',
    args: ['--mode', 'rpc', '--session', 'space 한글.jsonl'],
    cap: 'existing,extension_events',
  });
});

test('non-RPC flags pass straight through', () => {
  const r = simulate(
    ['--version'],
    `console.log(process.env.SENPI_RPC_CLIENT_CAPABILITIES);console.log(Bun.argv.at(-1));`
  );
  expect(r.status).toBe(0);
  expect(r.stdout).toBe('existing\n--version\n');
});

test('256 simultaneous tasks, repeated/reordered snapshots and a large frame', () => {
  const r = simulate(
    ['--mode=rpc'],
    `
    const send=v=>console.log(JSON.stringify(v));
    const snapshot=tasks=>send({type:'extension_event',name:'omo.task.updated',data:{tasks}});
    const tasks=Array.from({length:256},(_,i)=>({task_id:'task-'+i,name:'worker-'+i,status:'running'}));
    send({type:'agent_start'});
    snapshot(tasks);
    for(let n=0;n<30;n++)snapshot(tasks.reverse());
    send({type:'response',data:'물'.repeat(150000)});
    const end=tasks.map(t=>({...t,status:'completed',final_response:'끝',run_stats:{tool_calls:2}}));
    snapshot(end);snapshot(end);
    send({type:'agent_end'});`
  );
  expect(r.status).toBe(0);
  const rows = r.stdout
    .trimEnd()
    .split('\n')
    .map((s) => JSON.parse(s));
  expect(rows.length).toBe(256 * 3 + 3);
  expect(rows[0].type).toBe('agent_start');
  expect(rows.find((v) => v.type === 'response').data).toBe('물'.repeat(150000));
  expect(rows.at(-1).type).toBe('agent_end');
  for (const phase of ['start', 'update', 'end']) {
    const ids = rows.filter((v) => v.type === 'tool_execution_' + phase).map((v) => v.toolCallId);
    expect(new Set(ids).size).toBe(256);
  }
});

test('a child stream can settle before independent waves without losing the join', () => {
  const r = simulate(
    ['--mode', 'rpc'],
    `
    const send=v=>console.log(JSON.stringify(v));
    const snapshot=tasks=>send({type:'extension_event',name:'omo.task.updated',data:{tasks}});
    const a={task_id:'left',status:'running'},b={task_id:'right',status:'running'},c={task_id:'join',status:'running'};
    const done=t=>({...t,status:'completed',final_response:'OK',run_stats:{tool_calls:1}});
    send({type:'agent_start'});
    snapshot([a,b]);
    send({type:'agent_settled',aborted:false});
    await Bun.sleep(50);
    snapshot([done(a),done(b)]);
    await Bun.sleep(100);
    snapshot([done(a),done(b),c]);
    await Bun.sleep(100);
    snapshot([done(a),done(b),done(c)]);
    await Bun.sleep(1900);
    send({type:'response',command:'get_state'});
  `
  );
  expect(r.status).toBe(0);
  const rows = r.stdout
    .trimEnd()
    .split('\n')
    .map((s) => JSON.parse(s));
  expect(rows.filter((x) => x.type === 'tool_execution_end').map((x) => x.toolCallId)).toEqual([
    'omo-left',
    'omo-right',
    'omo-join',
  ]);
  expect(rows.filter((x) => x.type === 'agent_settled')).toHaveLength(1);
  expect(rows.slice(-3).map((x) => x.type)).toEqual(['tool_execution_end', 'agent_settled', 'response']);
});
