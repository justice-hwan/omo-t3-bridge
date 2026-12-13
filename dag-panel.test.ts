import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { statSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { wantsDagPanel } from './integration';
import { analyze, fromRun, type Board, type Step, interval } from './dag-model';
import { renderPanel } from './dag-panel';
import { publishPanel, renderMermaid } from './dag-files';
import { DiskJournal, definition, emptyBook, type Journal } from './workflow';

export const epoch = Date.parse('2024-01-01T00:00:00Z');
function step(id: string, deps: string[] = [], state: Step['state'] = 'pending'): Step {
  return { id, title: id, deps, state, attempt: 1, past: [] };
}
function board(...steps: Step[]): Board {
  return {
    source: 'T3',
    name: 'DAG 확인',
    key: 'test',
    at: epoch + 24000,
    created: epoch,
    capacity: 2,
    revision: 1,
    steps,
  };
}
function run(): ReturnType<Journal['read']>['runs'][number] {
  const plan = definition({
    key: 'test',
    name: 'Do not run <script>',
    nodes: [
      { id: 'A', title: "<svg onload='alert(1)'>\\", prompt: 'DO NOT EXPOSE', role: 'research' },
      { id: 'B', title: '제목', prompt: 'https://private.invalid', dependsOn: ['A'] },
    ],
  });
  return {
    plan,
    id: 'dag_00',
    created: new Date(epoch).toISOString(),
    history: [],
    inheritedModel: 'provider/model',
    revision: 1,
    stop: false,
    panel: true,
    jobs: [
      {
        id: 'A',
        attempt: 1,
        state: 'completed',
        request: 'secret-id',
        childRunId: 'secret-run',
        started: new Date(epoch + 100).toISOString(),
        checked: new Date(epoch + 6600).toISOString(),
        execution: {
          model: 'test/model',
          start: new Date(epoch + 600).toISOString(),
          end: new Date(epoch + 4500).toISOString(),
          tools: ['eval', 'eval', '<script>'],
        },
      },
      { id: 'B', attempt: 1, state: 'running', started: new Date(epoch + 6800).toISOString() },
    ],
  };
}
describe('opt-in', () => {
  test('Korean and English requests, not generic mass-ulw', () => {
    for (const q of [
      'DAG',
      'DAG 보여줘',
      '현재 DAG 현황',
      'mass ulw 진행하고 그래프로 보여줘',
      'mass ulw 실행하고 DAG 패널도 부탁',
      '이전 작업 그래프 열어',
      'DAG 시각화로 보여줘',
      'dag ulw 진행',
      'DAG-ULW',
      'mass ulw로 DAG 패널 보여줘',
      'mass ulw 실행하고 의존관계 시각화도',
      'Display the DAG',
      '[T3 Code: context]\n\nDAG 링크 줘',
    ])
      expect(wantsDagPanel(q)).toBe(true);
    for (const q of [
      'mass ulw 프로젝트 작업',
      'mass ulw 패널 UI 개선',
      'mass ulw로 매출 그래프 보여줘',
      'mass ulw로 카드 분포를 시각화해 줘',
      'dag ulw 말고 mass ulw',
      '이 실행의 DAG 패널 갱신을 꺼줘',
      'mass ulw 내 코드 확인해줘',
      'mass ulw로 DAG 알고리즘 구현 후 테스트해줘',
      'DAG.ts 파일을 보여줘',
      'DAG 패널 없이 해줘',
      'DAG는 보여주지 마',
      'DAG UI 확인해',
      'dag ulw. Do not display a DAG panel.',
      '일반 작업',
      '다시 해줘',
      'DAG란 뭐야?',
      'DAG 자료구조를 구현하자',
      'migrate DAG.ts',
      '그래프 검색',
      'native mass ulw DAG 패널 보여줘',
      '/dag',
      '원본 dag ulw',
      'mass ulw. 패널 없이 해줘',
      'dag ulw 링크는 생략',
      'dag ulw, no panel',
      'dag ulw without a visualization',
      'mass ulw 후 DAG는 그리지 말고 보고만 해줘',
      'Delegated task node:delegated-task:x (show DAG) in child thread abc [completed]:',
      '<skill name="mass-ulw"> show the DAG',
      '예시입니다.\n\`\`\`\nDAG 보여줘\n\`\`\`',
    ])
      expect(wantsDagPanel(q)).toBe(false);
  });
});
test('graph metrics deduplicate a diamond and do not turn waves into barriers', () => {
  const b = board(
    step('end', ['L', 'R']),
    step('R', ['root'], 'running'),
    step('root', [], 'completed'),
    step('L', ['root'], 'running'),
    step('leaf', ['root'])
  );
  const a = analyze(b);
  expect(a.critical).toEqual(['root', 'L', 'end']);
  expect(a.impact[0]).toEqual({ id: 'root', count: 4 });
  expect(a.levels.map((n) => n.length)).toEqual([1, 3, 1]);
  expect(a.ready.map((x) => x.id)).toEqual(['leaf']);
  expect(a.blockedBy.get('end')).toEqual(['L', 'R']);
  expect(a.waitingOn.get('L')).toBe(1);
  expect(a.edges).toBe(5);
});
test('topology and elapsed execution are distinct', () => {
  const b = board(step('B', [], 'completed'), step('A', [], 'completed'), step('C', ['A', 'B'], 'completed'));
  Object.assign(b.steps[0], { start: epoch + 1000, end: epoch + 13000, checked: epoch + 20000 });
  const a = analyze(b);
  expect(a.critical).toEqual(['A', 'C']);
  expect(a.timings[0]).toEqual({ id: 'B', ms: 12000 });
  expect(a.end).toBe(epoch + 20000);
  expect(interval(epoch + 500, epoch)).toBeUndefined();
});
test('bad edges and cycles are rejected', () => {
  for (const b of [
    board(step('X', ['Y'])),
    board(step('X', ['X'])),
    board(step('X'), step('X')),
    board(step('X'), step('Y', ['X', 'X'])),
  ])
    expect(() => analyze(b)).toThrow();
});
test('completed child metadata is sanitized and separate from operation timing', () => {
  const data = fromRun(run(), epoch + 19000);
  const html = renderPanel(data);
  expect(html).not.toMatch(
    /DO NOT EXPOSE|secret-id|private.invalid|secret-run|<script|<svg onload|<iframe|[\s]src=|fetch\(|http:|WebSocket/
  );
  expect(html).toContain('3.9초');
  expect(html).toContain('2.1초');
  expect(html).toContain('eval ×2');
  expect(html).toContain('other ×1');
  const mm = renderMermaid(data);
  expect(mm).toContain('A · 완료 · 3.9초');
  expect(mm).not.toMatch(/<|private|prompt|svg|url\(|click /i);
});
test('failed and retried branches retain first outcome; active join has individual prerequisites', () => {
  const f = run();
  f.history.push({ ...f.jobs[0], state: 'failed' });
  f.jobs[0] = { ...f.jobs[0], attempt: 2 };
  expect(renderPanel(fromRun(f))).toContain('1차 실패 · 3.9초');
  expect(renderMermaid(fromRun(f))).toContain('2차');
  const err = board(step('A', [], 'failed'), step('B', ['A'], 'skipped'));
  expect(renderPanel(err)).toContain('건너뜀');
  expect(renderPanel(err)).not.toContain('모두 완료');
});
test('narrow panel supports 12 simultaneous and 256 total, preserves dependencies', () => {
  for (const size of [12, 255]) {
    const workers = Array.from({ length: size }, (_, i) => step('w' + i, [], i < 12 ? 'running' : 'pending'));
    const b = board(
      ...workers,
      step(
        'join',
        workers.map((w) => w.id)
      )
    );
    const html = renderPanel(b);
    expect(analyze(b).edges).toBe(size);
    expect(html).toContain('join');
    expect(html).toContain('w' + (size - 1));
    expect(html.length).toBeLessThan(500000);
    if (size === 12) expect(renderMermaid(b)?.match(/ --> /g)?.length).toBe(12);
    else expect(renderMermaid(b)).toBeUndefined();
  }
});
test('private, fixed path and idempotent projection; disallow other files or symlinks', () => {
  const home = mkdtempSync(join(tmpdir(), 'omo-dag-panel-'));
  try {
    const journal = new DiskJournal('t1', home),
      book = emptyBook('t1'),
      r = run();
    book.runs.push(r);
    journal.write(book);
    const input = { run_id: r.id, panel_enabled: true, status: 'running' };
    expect(publishPanel(journal, { run_id: r.id })).not.toHaveProperty('panel');
    const first = publishPanel(journal, input).panel as { html: string; mermaid: string };
    expect(statSync(first.html).mode & 0o777).toBe(0o600);
    expect(statSync(join(first.html, '..')).mode & 0o777).toBe(0o700);
    const second = publishPanel(journal, input).panel as typeof first;
    expect(first.html).toEqual(second.html);
    expect(journal.read().rev).toBe(1);
    const userFile = join(home, 'owned.txt');
    writeFileSync(userFile, 'user-owned', { mode: 0o600 });
    rmSync(first.html);
    symlinkSync(userFile, first.html);
    const fail = publishPanel(journal, input);
    expect(fail).toHaveProperty('panel_warning');
    expect(fail.status).toBe('running');
    expect(readFileSync(userFile, 'utf8')).toBe('user-owned');
    expect(journal.read().rev).toBe(1);
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});

test('actual concurrency excludes dispatch time, incomplete data and adjacent boundaries', () => {
  const b = board(...['A', 'B', 'C', 'D'].map((id) => step(id, [], 'completed')));
  [
    [1, 6],
    [3, 6],
    [4, 5],
    [6, 10],
  ].forEach(([start, end], i) =>
    Object.assign(b.steps[i], { dispatched: epoch, start: epoch + start * 1000, end: epoch + end * 1000 })
  );
  const a = analyze(b);
  expect(a.peak).toBe(3);
  expect(a.overlapping).toBe(3000);
  expect(a.allMeasured).toBeTrue();
  b.steps[0].end = undefined;
  expect(analyze(b).allMeasured).toBeFalse();
  expect(renderPanel(b)).toContain('확인된 구간');
  expect(renderPanel(board(step('inactive', [], 'cancelled')))).not.toContain('총 0ms');
});

test('receipt times use confirmed intervals only, and stale running states have a timestamp', () => {
  const b = fromRun(run(), epoch + 24000);
  const preview = renderPanel(b);
  expect(preview).toContain('최대 2.1초');
  expect(preview).toContain('09:00:24 KST 기준');
  b.steps[0].checked = epoch + 3100;
  expect(renderPanel(b)).not.toContain('class="receipt"');
});
test('new file tabs use the key, previously issued links continue to open', () => {
  const home = mkdtempSync(join(tmpdir(), 'omo-panel-names-'));
  try {
    const journal = new DiskJournal('t2', home),
      book = emptyBook('t2'),
      r = run();
    book.runs.push(r);
    journal.write(book);
    const view = () => publishPanel(journal, { run_id: r.id, panel_enabled: true }).panel as { html: string };
    const first = view().html;
    expect(first.endsWith('/dag-test.html')).toBeTrue();
    const previous = join(first, '..', 'dag.html');
    writeFileSync(previous, readFileSync(first), { mode: 0o600 });
    expect(view().html).toBe(previous);
    const second = run();
    second.plan.key = '한글';
    second.id = 'dag_alt';
    book.runs.push(second);
    journal.write(book);
    expect((publishPanel(journal, { run_id: second.id, panel_enabled: true }).panel as any).html).toMatch(
      /\/dag-[a-f0-9]{10}\.html$/
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
