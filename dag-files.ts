import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { DiskJournal, ObjectMap } from './workflow';
import { fromRun, labels, type Board } from './dag-model';
import { renderPanel } from './dag-panel';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
function privatePath(p: string, dir: boolean) {
  const st = lstatSync(p);
  if (
    (dir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) ||
    (st.mode & 0o077) !== 0 ||
    st.uid !== process.getuid?.()
  )
    throw Error('Panel path is not private');
}
function privateFolder(p: string) {
  if (!existsSync(p)) mkdirSync(p, { mode: 0o700 });
  privatePath(p, true);
}
function replace(p: string, data: string, prefix: string) {
  if (Buffer.byteLength(data) > 1_950_000) throw Error('Diagram too large');
  if (existsSync(p)) {
    privatePath(p, false);
    if (lstatSync(p).size > 2_000_000) throw Error('Unrecognized file');
    const old = readFileSync(p, 'utf8');
    if (!old.startsWith(prefix)) throw Error('Unrecognized panel');
    if (old === data) return;
  }
  const tmp = p + '.' + randomUUID() + '.tmp';
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, p);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

// A deliberately plain fallback for T3's Mermaid surface. Node ids are
// validated by the bridge; never interpolate user titles in Mermaid syntax.
export function renderMermaid(b: Board) {
  if (b.steps.length > 64 || b.steps.reduce((n, s) => n + s.deps.length, 0) > 350) return undefined;
  const palette = {
    completed: '#075c49',
    failed: '#7c272b',
    running: '#154f84',
    pending: '#2b384b',
    review: '#603f10',
    cancelled: '#4d3344',
    skipped: '#463e4a',
  };
  const rows = ['flowchart TB'];
  const indices = new Map(b.steps.map((s, i) => [s.id, 'n' + i]));
  const edges: string[] = [];
  b.steps.forEach((s, i) => {
    const name = /^[\p{L}\p{N}_.-]{1,96}$/u.test(s.id) ? s.id : '작업 ' + (i + 1);
    const fill = Object.hasOwn(palette, s.state) ? palette[s.state as keyof typeof palette] : '#483d63';
    const time =
      s.start && s.end && s.end >= s.start ? ' · ' + ((s.end - s.start) / 1000).toFixed(1) + '초' : '';
    const attempt = s.attempt > 1 ? ' · ' + s.attempt + '차' : '';
    rows.push(
      `  n${i}["${name} · ${labels[s.state]}${attempt}${time}"]`,
      `  style n${i} fill:${fill},stroke:#91a5c0,color:#ffffff`
    );
    for (const dep of s.deps) edges.push(`  ${indices.get(dep)} --> n${i}`);
  });
  return [...rows, ...edges, ''].join('\n');
}

export function publishPanel(journal: DiskJournal, result: ObjectMap) {
  if (result.panel_enabled !== true || typeof result.run_id !== 'string') return result;
  // The projector cannot schedule, resume, stop, or fail the work. Reread the
  // committed version, render once per action, and never publish stale turns.
  try {
    const book = journal.read();
    const r = book.runs.find((r) => r.id === result.run_id && r.panel === true);
    if (!r) return result;
    const panels = join(journal.directory, 'panels');
    privatePath(journal.directory, true);
    privateFolder(panels);
    const dir = join(panels, hash(journal.thread + '\0' + r.id).slice(0, 36));
    privateFolder(dir);
    const at = Date.now(),
      data = fromRun(r, at);
    const html = renderPanel(data, true);
    const mm = renderMermaid(data);
    // Keep pre-existing links stable, but distinguish new graphs in the tab strip.
    const slug = /^[a-zA-Z0-9_-]{1,48}$/.test(r.plan.key) ? r.plan.key : hash(r.id).slice(0, 10);
    const stem = existsSync(join(dir, 'dag.html')) ? 'dag' : 'dag-' + slug;
    const panel = join(dir, stem + '.html'),
      fallback = join(dir, stem + '.mmd');
    const marker = '<!-- omo-t3-bridge dag v1 -->\n',
      comment = '%% omo-t3-bridge dag v1\n';
    const lock = join(dir, '.publishing');
    const fd = openSync(lock, 'wx', 0o600);
    try {
      if (journal.read().rev !== book.rev) throw Error('Newer graph already committed');
      replace(panel, marker + html, marker);
      if (mm) replace(fallback, comment + mm, comment);
    } finally {
      closeSync(fd);
      unlinkSync(lock);
    }
    return {
      ...result,
      panel: {
        html: panel,
        ...(mm ? { mermaid: fallback } : {}),
        updated_at: new Date(at).toISOString(),
        source: 't3-file-preview',
      },
    };
  } catch {
    return {
      ...result,
      panel_warning:
        'Panel unavailable. Workflow state is independent. On a DAG request, use action panel with the existing run_id to regenerate.',
    };
  }
}
