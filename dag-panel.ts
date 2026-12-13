import {
  analyze,
  labels,
  active,
  safeText,
  interval,
  type Step,
  type Board,
  type Analysis,
} from './dag-model';
const escape = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const txt = (s: string, n = 96) => escape(safeText(s, n));
const clip = (s: string, n: number) => {
  let size = 0,
    value = '';
  for (const ch of s) {
    size += ch.codePointAt(0)! > 255 ? 1.8 : 1;
    if (size > n) return value + '…';
    value += ch;
  }
  return value;
};
function seconds(ms?: number) {
  if (ms === undefined) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + '초';
  return Math.floor(ms / 60000) + '분 ' + Math.floor((ms % 60000) / 1000) + '초';
}
const localTime = new Intl.DateTimeFormat('en-GB', {
  hourCycle: 'h23',
  timeZone: 'Asia/Seoul',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const clock = (at: number) => localTime.format(at);
const modelName = (v?: string) => v?.split('/').pop()?.replace(/^gpt-/i, 'GPT-') ?? '';
const list = (ids: string[], n = 3) =>
  ids
    .slice(0, n)
    .map((id) => txt(clip(id, 18)))
    .join(', ') + (ids.length > n ? ' 외 ' + (ids.length - n) + '개' : '');
function color(n: Step) {
  if (n.state === 'completed') return 'good';
  if (n.state === 'failed') return 'bad';
  if (['review', 'unknown', 'cancel_requested', 'paused'].includes(n.state)) return 'warn';
  if (active(n)) return 'busy';
  if (['skipped', 'cancelled'].includes(n.state)) return 'off';
  return 'idle';
}
function label(n: Step, a: Analysis) {
  if (n.state === 'pending')
    return a.blockedBy.get(n.id)!.length ? '선행 대기' : a.running ? '순서 대기' : '준비';
  return labels[n.state];
}
function duration(n: Step, at: number) {
  if (n.start !== undefined && n.end !== undefined) return seconds(interval(n.start, n.end));
  if (n.dispatched !== undefined && (active(n) || n.checked))
    return (active(n) ? '요청 후 ' : '') + seconds(interval(n.dispatched, n.checked ?? at));
  return '';
}
function liveMessage(a: Analysis, b: Board) {
  const fail = a.steps.filter((n) => ['failed', 'review', 'unknown', 'cancel_requested'].includes(n.state));
  const delayed = a.steps.filter((n) => n.state === 'skipped');
  if (fail.length)
    return `<strong>${list(fail.map((n) => n.id))}</strong> 작업을 확인하세요.${delayed.length ? ' 후속 ' + delayed.length + '개를 건너뛰었어요.' : ''}`;
  if (a.finished) {
    if (a.successful !== a.steps.length)
      return `완료 ${a.successful}개 · 중단 또는 건너뜀 ${a.steps.length - a.successful}개`;
    const slow = a.timings[0];
    if (a.retries) return `다시 실행한 작업을 포함해 ${a.successful}개가 모두 완료됐어요.`;
    return slow && a.timings.length === a.steps.filter((n) => n.state === 'completed').length
      ? `가장 오래 걸린 작업은 <strong>${txt(clip(slow.id, 20))}</strong> · ${seconds(slow.ms)}`
      : `모든 작업이 완료됐어요.`;
  }
  const joins = a.pending
    .filter((n) => a.blockedBy.get(n.id)!.length)
    .sort((x, y) => a.blockedBy.get(x.id)!.length - a.blockedBy.get(y.id)!.length);
  if (joins.length) {
    const n = joins[0],
      missing = a.blockedBy.get(n.id)!;
    return `<strong>${txt(clip(n.id, 18))}</strong> 시작까지 ${list(missing, 2)} 완료 대기 <span class="muted">(${n.deps.length - missing.length}/${n.deps.length})</span>`;
  }
  if (a.ready.length && b.capacity && a.running >= b.capacity)
    return `병렬 한도 ${b.capacity}개 사용 중 · ${a.ready.length}개가 빈자리를 기다려요.`;
  return a.running
    ? `${list(a.steps.filter(active).map((n) => n.id))} 작업 중`
    : '첫 작업을 준비하고 있어요.';
}
function colorMark(n: Step) {
  return n.state === 'completed'
    ? '✓'
    : n.state === 'failed'
      ? '×'
      : active(n)
        ? '▶'
        : n.state === 'skipped'
          ? '↷'
          : n.state === 'unknown' || n.state === 'review'
            ? '!'
            : '○';
}
function draw(b: Board, a: Analysis) {
  // A narrow T3 panel cannot show dozens of crossed arrows legibly. A dense
  // layer instead lists its nodes, with exact edges preserved in the rows.
  const condensed =
    a.levels.some((row) => row.length > 3) ||
    a.levels.length > 7 ||
    a.steps.some((n) => n.deps.some((d) => a.depth.get(n.id)! - a.depth.get(d)! > 1));
  if (condensed) {
    return `<div class="groups">${a.levels
      .map((row, i) => {
        const complete = row.filter((n) => n.state === 'completed').length;
        const prev = a.levels[i - 1];
        const join =
          prev &&
          row.length === 1 &&
          row[0].deps.length === prev.length &&
          prev.every((s) => row[0].deps.includes(s.id));
        const preceding = join
          ? `<div class="join micro muted">↓ 선행 ${prev.filter((n) => n.state === 'completed').length} / ${prev.length} 완료</div>`
          : '';
        return `<section>${preceding}<div class="line micro muted"><b>${i + 1}단계</b><span>${complete} / ${row.length} 완료</span></div>
        <div class="pills">${row.map((n) => `<span class="${color(n)} pill" title="${txt(n.title)} · ${txt(label(n, a))}"><b>${colorMark(n)}</b><span>${txt(clip(n.id, 11))}</span></span>`).join('')}</div></section>`;
      })
      .join('')}</div>`;
  }
  const W = 360,
    band = 101,
    h = 68;
  const xy = new Map<string, { left: number; y: number; cx: number; width: number }>();
  a.levels.forEach((row, i) => {
    const width = row.length === 1 ? 218 : row.length === 2 ? 169 : 111;
    row.forEach((n, j) => {
      const left = (W - row.length * width - (row.length - 1) * 10) / 2 + j * (width + 10);
      xy.set(n.id, { left, y: i * band + 3, cx: left + width / 2, width });
    });
  });
  const parts: string[] = [];
  for (const n of a.steps) {
    const t = xy.get(n.id)!;
    for (const d of n.deps) {
      const s = xy.get(d)!,
        src = a.byId.get(d)!,
        py = s.y + h,
        ty = t.y - 5;
      const incoming = [...n.deps].sort((x, y) => xy.get(x)!.cx - xy.get(y)!.cx);
      const tx = t.cx + (incoming.indexOf(d) - (incoming.length - 1) / 2) * Math.min(30, t.width / 4);
      const targets = [...a.out.get(d)!].sort((x, y) => xy.get(x)!.cx - xy.get(y)!.cx);
      const sx = s.cx + (targets.indexOf(n.id) - (targets.length - 1) / 2) * Math.min(30, s.width / 4);
      const passing = src.state === 'completed';
      const klass = passing ? 'good' : src.state === 'failed' ? 'bad' : active(src) ? 'busy' : 'idle';
      parts.push(
        `<g class="${klass}"><title>${txt(d)} → ${txt(n.id)}</title><path d="M${sx} ${py} C${sx} ${py + 16} ${tx} ${ty - 16} ${tx} ${ty}" fill="none" stroke="var(--c)" stroke-width="1.65" ${passing ? '' : 'stroke-dasharray="4 3"'}/><path d="M${tx - 3.5} ${ty - 2}l3.5 6 3.5-6Z" fill="var(--c)"/></g>`
      );
    }
  }
  for (const n of a.steps) {
    const p = xy.get(n.id)!,
      width = p.width;
    const title = n.title === n.id ? n.id : n.id + ' · ' + n.title;
    const live = active(n);
    const sub =
      n.state === 'pending' && n.deps.length
        ? `선행 ${n.deps.length - a.blockedBy.get(n.id)!.length}/${n.deps.length}`
        : duration(n, b.at);
    parts.push(`<g transform="translate(${p.left} ${p.y})" class="${color(n)}">
      <title>${txt(title)} · ${txt(label(n, a))} ${sub}</title>
      <rect x="0" y="0" width="${width}" height="${h}" rx="9" fill="var(--panel)" stroke="var(--c)" stroke-width="${live ? 1.8 : 1}" stroke-opacity="${live ? 1 : 0.68}"/>
      <rect width="${width}" height="${h}" rx="9" fill="var(--c)" opacity="${live ? 0.095 : 0.04}"/>
      <text x="10" y="18" fill="var(--c)" font-size="11.5" font-weight="650">${colorMark(n)} ${txt(label(n, a))}${n.attempt > 1 ? ' · ' + n.attempt + '차' : ''}</text>
      <text x="10" y="38" fill="var(--ink)" font-size="13.5" font-weight="650">${txt(clip(title, Math.floor((width - 24) / 7.7)))}</text>
      <text x="10" y="55" font-size="11.5" fill="var(--sub)">${txt(clip(sub || (n.state === 'skipped' ? '선행 미완료' : n.state === 'pending' ? '시작 전' : '시간 미수집'), Math.floor((width - 20) / 6.8)))}</text>
    </g>`);
  }
  const H = (a.levels.length - 1) * band + h + 6;
  return `<svg class="map" viewBox="0 0 360 ${H}" role="img" aria-label="${a.steps.length}개 작업의 의존관계">${parts.join('')}</svg>`;
}
function showSteps(a: Analysis) {
  return a.steps
    .map((n) => {
      const unmet = a.blockedBy.get(n.id)!;
      const meta: string[] = [];
      const stamp = (time?: number) => (time === undefined ? '—' : clock(time));
      if (n.model) meta.push('실행 모델 ' + txt(modelName(n.model)));
      else if (n.requested) meta.push('요청 모델 ' + txt(modelName(n.requested)));
      if (n.role && n.role !== 'general') meta.push(txt(n.role));
      if (n.device) meta.push('기기 ' + txt(n.device));
      if (n.workspace) meta.push('프로젝트 ' + txt(n.workspace));
      const rows: string[] = [];
      if (n.deps.length)
        rows.push(
          '선행 ' +
            (n.deps.length - unmet.length) +
            '/' +
            n.deps.length +
            ' · ' +
            n.deps.map((id) => txt(id)).join(', ')
        );
      if (unmet.length) rows.push((n.state === 'skipped' ? '미완료 ' : '기다리는 작업 ') + list(unmet));
      if (n.start && n.end)
        rows.push(`실행 ${stamp(n.start)} → ${stamp(n.end)} · ${seconds(interval(n.start, n.end))}`);
      if (n.dispatched)
        rows.push(`요청 ${stamp(n.dispatched)}${n.checked ? ' → 확인 ' + stamp(n.checked) : ''}`);
      if (n.checked && n.end && n.checked >= n.end)
        rows.push('종료 후 부모 확인까지 ' + seconds(n.checked - n.end));
      if (n.tools !== undefined) {
        const counts = new Map<string, number>();
        for (const tool of n.tools) counts.set(tool, (counts.get(tool) ?? 0) + 1);
        rows.push(
          `도구 ${n.tools.length}회${n.partial ? ' 이상' : ''} · ${[...counts].map(([key, count]) => txt(key) + ' ×' + count).join(', ') || '기록 없음'}`
        );
      }
      if (a.descendants.get(n.id)?.size)
        rows.push(
          `영향받는 후속 작업 ${a.descendants.get(n.id)!.size}개${a.waitingOn.has(n.id) ? ' · 직접 대기 ' + a.waitingOn.get(n.id) + '개' : ''}`
        );
      for (const past of n.past)
        rows.push(
          `${past.attempt}차 ${Object.hasOwn(labels, past.state) ? labels[past.state as Step['state']] : '종료'}${past.duration !== undefined ? ' · ' + seconds(past.duration) : ''}`
        );
      const expanded =
        n.state === 'failed' ||
        n.state === 'review' ||
        n.state === 'unknown' ||
        n.past.length > 0 ||
        (active(n) && a.running <= 3);
      return `<details class="${color(n)} entry" ${expanded ? 'open' : ''}><summary><span class="glyph">${colorMark(n)}</span><span class="name">${txt(n.id === n.title ? n.title : n.id + ' · ' + n.title)}</span><span class="badge">${txt(label(n, a))}${n.attempt > 1 ? ' ' + n.attempt + '차' : ''}</span></summary>
    <div class="meta">${[meta.join(' · '), ...rows]
      .filter(Boolean)
      .map((row) => '<div>' + row + '</div>')
      .join('')}</div></details>`;
    })
    .join('');
}

// A parent can process simultaneous receipts in separate turns. The lag
// includes delivery and model time, so never present it as child runtime.
function confirmations(a: Analysis) {
  const rows = a.steps
    .flatMap((n) => {
      if (n.end === undefined || n.checked === undefined || n.checked < n.end) return [];
      return [{ id: n.id, end: n.end, checked: n.checked, ms: n.checked - n.end }];
    })
    .sort((x, y) => x.checked - y.checked);
  if (!rows.length) return '';
  const max = Math.max(...rows.map((r) => r.ms));
  return `<details class="receipt"><summary><b class="name">종료 후 부모 확인까지</b><span class="micro muted">최대 ${seconds(max)}</span></summary>
  <div class="receiptGrid micro"><b>작업</b><b>자식 종료</b><b>부모 확인</b><b>시차</b>
  ${rows.map((r) => `<span>${txt(r.id)}</span><span>${clock(r.end)}</span><span>${clock(r.checked)}</span><span>${seconds(r.ms)}</span>`).join('')}</div>
  <div class="muted micro">한국 시간 · 결과를 확인한 순서예요. 시차는 알림 전달과 부모의 처리 시간을 포함해요.</div></details>`;
}
function timeline(a: Analysis, b: Board) {
  if (a.steps.length > 24 || !a.steps.some((n) => n.start ?? n.dispatched)) return '';
  const ms = a.end - b.created;
  if (ms <= 0) return '';
  const percent = (t: number) => Math.min(100, Math.max(0, (100 * (t - b.created)) / ms)).toFixed(3) + '%';
  const bars = a.levels
    .flat()
    .map((n) => {
      const begin = n.dispatched ?? n.start;
      const end = n.checked ?? n.end ?? (active(n) ? b.at : undefined);
      const bar = (from: number, to: number, solid: boolean) =>
        `<i class="${solid ? 'solid' : 'range'}" style="left:${percent(from)};width:${percent(Math.max(0, to - from) + b.created)}"></i>`;
      return `<div class="lane ${color(n)}"><span title="${txt(n.id)}">${txt(clip(n.id, 11))}</span><div class="track">${begin && end ? bar(begin, end, false) : ''}${n.start && n.end ? bar(n.start, n.end, true) : ''}</div><span>${duration(n, b.at) || '—'}</span></div>`;
    })
    .join('');
  return `<div class="section"><div class="line"><b>실행 구간</b><span class="muted micro">요청부터 확인까지</span></div>
    <div class="lanes">${bars}</div><div class="muted micro">${a.timings.length ? '진한 구간은 실제 실행 · 옅은 구간은 배정 및 확인 대기' : '요청 시각 기준 · 실행 시각 미수집'}${a.retries ? ' · 최종 시도 기준' : ''}</div></div>`;
}
const css = `
:root{color-scheme:light dark;--ink:var(--foreground,light-dark(#162638,#eff5fd));--sub:var(--muted-foreground,light-dark(#536579,#a4b2c6));--rule:var(--border,light-dark(#d7e0ea,#303942));--panel:var(--card,light-dark(#fff,#131e2e));--mint:light-dark(#007353,#4ddab1);--sky:light-dark(#135cc3,#70b5ff);--red:light-dark(#b22538,#ff7985);--amber:light-dark(#844f01,#ffc368)}
*{box-sizing:border-box}body{margin:0;color:var(--ink);font:13px/1.5 var(--font-sans,system-ui),sans-serif;word-break:keep-all;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}main{max-width:780px;margin:0 auto}.good{--c:var(--mint)}.bad{--c:var(--red)}.warn{--c:var(--amber)}.busy{--c:var(--sky)}.idle,.off{--c:var(--sub)}
.line,.lane,summary,.tag{display:flex;align-items:center;justify-content:space-between;gap:8px}.micro{font-size:11.5px}.muted{color:var(--sub)}.tag{gap:5px;color:var(--c);font-weight:650;flex-shrink:0}.dot{height:7px;width:7px;background:var(--c);border-radius:50%}
header{margin:4px 0 12px}.heading{font-size:16px;letter-spacing:-.035em;line-height:1.4;margin:6px 0;font-weight:650}.stat{font-size:12px;flex:none}.meter{display:flex;gap:3px;margin:11px 0 8px}.meter i{display:block;height:5px;background:var(--c);border-radius:3px;min-width:1px}.meter .idle,.meter .off{opacity:.28}
.hint{margin:11px 0;padding:9px 12px;background:color-mix(in srgb,var(--c) 8%,transparent);border-left:3px solid var(--c);font-size:12.5px;border-radius:0 6px 6px 0}
.section{border-top:1px solid var(--rule);margin-top:14px;padding-top:13px}b,strong{font-weight:650}.map{display:block;width:100%;max-width:464px;margin:14px auto 10px}.groups{margin:9px 0 13px}.groups section+section{margin-top:10px}.join{text-align:center;margin:5px 0;color:var(--sub)}.pills{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(78px,100%),1fr));gap:4px;margin-top:5px}.pill{display:flex;gap:5px;justify-content:center;align-items:center;padding:6px 3px;border:1px solid color-mix(in srgb,var(--c) 35%,transparent);background:color-mix(in srgb,var(--c) 7%,transparent);font-size:12px;border-radius:6px}.pill b,.badge,.glyph{color:var(--c)}
.metrics{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;font-size:12px;margin-top:6px}.metrics span:nth-child(odd){color:var(--sub)}.lanes{display:grid;gap:6px;margin:9px 0}.lane{font-size:11.5px}.lane span:first-child{width:22%;text-overflow:ellipsis;white-space:nowrap;overflow:hidden}.lane span:last-child{text-align:right;min-width:56px;max-width:36%}.track{flex:1;position:relative;height:10px;border-radius:3px;background:color-mix(in srgb,var(--sub) 9%,transparent);overflow:hidden}.track i{position:absolute;height:100%;min-width:2px;border-radius:3px;background:var(--c)}.track .range{opacity:.32}
.receipt{border-top:1px solid var(--rule);margin-top:12px}.receiptGrid{display:grid;grid-template-columns:minmax(40px,1fr) repeat(3,minmax(56px,auto));gap:5px 10px;align-items:center;margin-bottom:8px}.receiptGrid>*:nth-child(4n){text-align:right}.receiptGrid b{color:var(--sub);font-weight:500}.receiptGrid span{font-variant-numeric:tabular-nums}.asof{margin-top:5px}
.entry{border-bottom:1px solid var(--rule)}summary{padding:10px 0;list-style:none;cursor:pointer;outline-offset:2px}summary::-webkit-details-marker{display:none}.glyph{width:15px;text-align:center}.badge{font-size:11.5px;flex:none;font-weight:650}.name{flex:1;min-width:0;font-size:12.5px;font-weight:550}summary:after{content:'⌄';font-size:14px;color:var(--sub)}details[open]>summary:after{transform:rotate(180deg)}.meta{padding:0 2px 12px 23px;font-size:12px;line-height:1.7;color:var(--sub)}footer{margin-top:12px}
@media(max-width:290px){.receiptGrid{font-size:10px;gap:4px;grid-template-columns:minmax(25px,1fr) repeat(3,minmax(43px,auto))}.line{flex-wrap:wrap;gap:4px}.metrics{grid-template-columns:1fr;gap:3px}.micro{font-size:10.5px}.name{font-size:11px}.badge{font-size:10px}.hint{font-size:11px}.entry summary{gap:5px}}
`;
export function renderPanel(b: Board, file = false) {
  const a = analyze(b),
    total = b.steps.length;
  const group =
    a.successful === total ? 'good' : a.failed ? 'bad' : a.needsReview ? 'warn' : a.running ? 'busy' : 'idle';
  const count = (k: string) => a.steps.filter((n) => color(n) === k).length;
  const max = a.impact[0]?.count;
  const impact = max ? a.impact.filter((n) => n.count === max).map((n) => n.id) : [];
  const models = [...new Set(b.steps.map((n) => n.model).filter((v): v is string => !!v))];
  const path =
    a.critical.length <= 6
      ? a.critical.map((i) => txt(clip(i, 16))).join(' → ')
      : txt(clip(a.critical[0], 16)) + ' → … → ' + txt(clip(a.critical.at(-1)!, 16));
  const ms = a.knownDuration ? interval(b.created, a.end) : undefined;
  const title = txt(b.name || b.key);
  const size = txt(b.source === 'T3' ? 'T3 서브에이전트' : 'OmO 원본');
  const locale = file ? 'main{padding:15px}body{background:light-dark(#fafcfe,#0e141e)}' : '';
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${title}</title><style>${css}${locale}</style></head>
<body><main><header class="${group}"><div class="line micro"><span class="muted">${size} · ${txt(b.key)}${b.revision > 1 ? ' · 수정 ' + (b.revision - 1) + '회' : ''}</span><span class="tag"><i class="dot"></i>${a.state}</span></div>
<div class="line"><div class="heading">${title}</div><strong class="stat">${a.successful} / ${total} 완료</strong></div>
<div class="meter" aria-hidden="true">${['good', 'busy', 'bad', 'warn', 'off', 'idle']
    .filter((c) => count(c) > 0)
    .map((c) => `<i class="${c}" style="flex:${count(c)}"></i>`)
    .join('')}</div>
<div class="line micro muted"><span>${a.levels.length}단계 · 연결 ${a.edges}개${b.capacity ? ' · 동시 한도 ' + b.capacity + '개' : ''}</span><span>${a.finished ? '총 ' : '경과 '}${seconds(ms)}</span></div>
${!a.finished ? `<div class="micro muted asof">${clock(b.at)} KST 기준 · 부모가 상태를 확인할 때 갱신</div>` : ''}
<div class="hint">${liveMessage(a, b)}</div></header>
${draw(b, a)}
<div class="metrics"><span>최장 경로</span><span>${path} · ${a.critical.length}단계</span>
${max ? `<span>후속 영향</span><span>${list(impact, 2)}${impact.length > 1 ? ' · 각 ' : ' → '}${max}개</span>` : ''}
${a.peak > 1 ? `<span>병렬 실행</span><span>최대 ${a.peak}개 · ${seconds(a.overlapping)} 겹침${a.allMeasured ? '' : ' (확인된 구간)'}</span>` : ''}
${a.running ? `<span>진행 상황</span><span>실행 ${a.running}개 · 선행 대기 ${a.pending.length - a.ready.length}개 · 준비 ${a.ready.length}개</span>` : ''}
${models.length ? `<span>실행 모델</span><span>${list(models.map(modelName), 2)}</span>` : ''}
</div>
${timeline(a, b)}${confirmations(a)}
<div class="section"><div class="line"><b>작업 상세</b><span class="muted micro">이전 시도 ${a.retries}건 · KST</span></div>
${showSteps(a)}</div>
<footer class="muted micro">기록 시각 ${clock(b.at)} KST · ${b.source === 'T3' ? '브리지 상태 기준' : 'OmO 상태 기준'}<br>최장 경로는 의존 단계 수로 계산해요.</footer>
</main></body></html>`;
}
