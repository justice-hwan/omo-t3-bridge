import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { isMap, type ObjectMap } from './workflow';

export type Source = { path?: string; source?: string; scope?: string };
export type Tool = {
  name: string;
  description?: string;
  sourceInfo?: Source;
  exposure?: string;
  parameters?: ObjectMap;
};
export type Command = {
  name: string;
  description?: string;
  source?: string;
  sourceInfo?: Source;
  syntax?: string;
};
export type Toolset = {
  getAllTools(): Tool[];
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  getCommands(): Command[];
};
export function owned(pi: Toolset, name: string, path: string) {
  const tools = pi.getAllTools().filter((t) => t.name === name);
  return (
    tools.length === 1 && !!tools[0]?.sourceInfo?.path && resolve(tools[0].sourceInfo.path) === resolve(path)
  );
}
function stock(t: Tool) {
  const src = t.sourceInfo;
  if (!src?.path || t.exposure === 'model-only') return false;
  if (src.source === 'builtin')
    return /^<builtin:[\w-]+>$/.test(src.path) || src.path === 'builtin:' + t.name;
  if (src.scope !== 'system') return false;
  const file = relative(join(homedir(), '.omo', 'binary-runtime'), src.path);
  return (
    src.source === 'cli' &&
    /^[\w.+-]+\/plugin\/extensions\/omo(?:[-\w]*)\.js$/.test(file) &&
    !file.startsWith('..')
  );
}
function stockTools(pi: Toolset) {
  const all = pi.getAllTools(),
    seen = new Map<string, number>();
  for (const t of all) seen.set(t.name, 1 + (seen.get(t.name) ?? 0));
  return all.filter((t) => stock(t) && seen.get(t.name) === 1);
}
// OmO 5.1.107 marks workflow and monitor as direct, but keeps them in
// the eval kernel. The dynamic AST server also resolves its name in eval.
function viaKernel(t: Tool) {
  return (
    t.exposure === 'eval' ||
    t.name === 'workflow' ||
    t.name === 'monitor' ||
    t.name.startsWith('mcp__ast_grep_')
  );
}
function access(t: Tool, active: Set<string>) {
  if (viaKernel(t)) return 'eval';
  if (active.has(t.name)) return 'active';
  return t.exposure === 'search' ? 'search' : 'on-demand';
}
// These are hints, never command execution or an attempt to emulate the
// terminal UI. Names are always resolved against the current session.
const aliases = new Map(
  Object.entries({
    'mass-ulw': 'mass-ulw',
    'dag-ulw': 'mass-ulw',
    massulw: 'mass-ulw',
    dagulw: 'mass-ulw',
    ulw: 'ultrawork',
    'ulw-plan': 'ulw-plan',
    'ulw-execute': 'ulw-execute',
    'ulw-research': 'ulw-research',
    'ulw-loop': 'ulw-loop',
  })
);
function lookup(value: string) {
  const raw = value.trim().replace(/^[/\$]/, '');
  const short = raw
    .replace(/^skill:/, '')
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  return aliases.has(short) ? 'skill:' + aliases.get(short) : raw;
}
const routes = new Map(
  Object.entries({
    dag: 'For T3 child graphs, use omo_t3_workflow list, snapshot or attach. For original OmO DAGs use eval and tool.workflow. Do not mix their run IDs.',
    tasks:
      'For this T3 graph use omo_t3_workflow list or snapshot. For native OmO workers use task_output on known tasks.',
    'task-kill':
      'T3 graph nodes use omo_t3_workflow cancel with run_id and node_id. Native OmO workers use task_cancel. Verify ownership and target before stopping.',
    remote:
      'See skill:omo-relay. Use eval with tool.devices for discovery and tool.thread_list for OmO sessions. Account setup may require a local terminal.',
    goal: 'See get_goal, create_goal and update_goal. Inspect the current goal before changing it.',
    todo: 'Use the native todo tool for the current OmO session.',
    help: 'Use omo_features list or describe here. Keyboard shortcuts and TUI controls apply in the native OmO terminal.',
    computer:
      'See the computer tool and skill:computer-use. Requires an available device and the relevant permissions.',
    memory:
      'See the native memory tool. A command being listed does not establish an initialized memory repository.',
    'skill:mass-ulw':
      'Use omo_t3_workflow plan for a preview, start for T3 children. JS eval can pass sdk.define(...).node(...).definition() as definition. Explicit native mass-ulw uses the original OmO SDK and workers.',
    'skill:ulw-loop':
      'Use the installed agentToolkit SDK inside JS eval. Check for an existing plan before starting. This is separate from the /loop timer.',
    'skill:ulw-plan': 'Follow the installed skill and its scripts/scaffold-plan.mjs in the current project.',
    'skill:ulw-execute':
      'Read the selected plan and Boulder state first. Respect the requested backend and worktree.',
    'skill:ulw-research':
      'Use the installed evidence and claim checks. A live search or service is not implied by availability.',
  })
);
export const catalogDescription =
  'Discover OmO tools, skills and native commands in this T3 session. status checks the live integration. list returns grouped names. describe with name returns the actual description, schema or skill path. enable with names makes selected OmO tools available for this session without executing them. reset releases only additions. Eval-only tools are used through eval. Never infer that external accounts, permissions or terminal UI are available from registration alone.';
export const catalogSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['list', 'describe', 'enable', 'reset', 'status'] },
    name: { type: 'string' },
    names: { type: 'array', items: { type: 'string' } },
    query: { type: 'string' },
  },
  required: ['action'],
};
export class Catalog {
  private added = new Set<string>();
  constructor(private pi: Toolset) {}
  clear() {
    const current = this.pi.getActiveTools(),
      updated = current.filter((t) => !this.added.has(t));
    if (updated.length !== current.length) this.pi.setActiveTools(updated);
    this.added.clear();
  }
  refresh() {
    if (!this.added.size) return;
    const tools = stockTools(this.pi),
      active = this.pi.getActiveTools();
    const missing = [...this.added].filter(
      (n) => !active.includes(n) && tools.some((t) => t.name === n && !viaKernel(t))
    );
    if (missing.length) this.pi.setActiveTools([...active, ...missing]);
  }
  skills() {
    return new Set(
      this.pi
        .getCommands()
        .filter((c) => c.source === 'skill' && c.name.startsWith('skill:'))
        .map((c) => c.name.slice(6))
    );
  }
  execute(input: ObjectMap): ObjectMap {
    const tools = stockTools(this.pi);
    const entries = this.pi.getCommands();
    const active = new Set(this.pi.getActiveTools());
    const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
    const queryName = lookup(query);
    const match = (t: Tool | Command) =>
      !query ||
      t.name.toLowerCase().includes(query) ||
      t.name === queryName ||
      (t.description ?? '').toLowerCase().includes(query);
    const groups = ['active', 'on-demand', 'search', 'eval'];
    switch (input.action) {
      case 'status': {
        const counts = Object.fromEntries(
          groups.map((k) => [k, tools.filter((t) => access(t, active) === k).length])
        );
        const origin = tools.find((t) => t.name === 'task')?.sourceInfo?.path;
        return {
          omo: origin?.match(/\/binary-runtime\/([^/]+)\//)?.[1] ?? 'unknown',
          tools: tools.length,
          access: counts,
          skills: this.skills().size,
          commands: entries.filter((e) => e.source !== 'skill').length,
          sessionAdditions: [...this.added],
          examples: [
            'mass ulw',
            'native mass-ulw',
            'omo_features list',
            'omo_features describe skill:ulw-plan',
          ],
          note: 'Registration and activation only. Commands using a terminal UI may require the OmO terminal. Account and device connections have not been probed.',
        };
      }
      case 'list': {
        const filtered = tools.filter(match);
        return {
          registered: filtered.length,
          tools: Object.fromEntries(
            groups.map((k) => [k, filtered.filter((t) => access(t, active) === k).map((t) => t.name)])
          ),
          skills: entries
            .filter((c) => c.source === 'skill' && match(c))
            .map((c) => c.name.replace(/^skill:/, '')),
          commands: entries.filter((c) => c.source !== 'skill' && match(c)).map((c) => c.name),
          usage:
            'Use describe with name, skill:name or /command. Use enable for on-demand tools, tool_search for search, eval for eval-only tools. Commands are host metadata, not a guarantee of interactive TUI support. No action was run.',
        };
      }
      case 'describe': {
        if (typeof input.name !== 'string') throw Error('Expected a name');
        const key = lookup(input.name);
        const tool = tools.find((t) => t.name === key);
        if (tool && !input.name.startsWith('/')) {
          return {
            type: 'tool',
            name: key,
            access: access(tool, active),
            description: tool.description,
            parameters: tool.parameters,
          };
        }
        const entry = entries.find((c) => c.name === key) ?? entries.find((c) => c.name === 'skill:' + key);
        if (!entry) throw Error('No matching installed command, tool or skill.');
        const guidance = routes.get(entry.name);
        return entry.source === 'skill'
          ? {
              type: 'skill',
              name: entry.name,
              description: entry.description,
              path: entry.sourceInfo?.path,
              guidance,
              usage:
                'Use the registered skill. Read SKILL.md through the normal read tool if it is not loaded.',
            }
          : {
              type: 'command',
              name: entry.name,
              description: entry.description,
              syntax: entry.syntax,
              guidance,
              usage:
                'Native command. Prefer a supported RPC tool in T3. Some menus and dialogs need the OmO terminal.',
            };
      }
      case 'enable': {
        const names = input.names ?? [input.name];
        if (
          !Array.isArray(names) ||
          !names.length ||
          names.some((n) => typeof n !== 'string' || !tools.some((t) => t.name === n))
        )
          throw Error('Choose registered OmO tools by exact name.');
        const selected = tools.filter((t) => names.includes(t.name));
        const additions = selected.filter((t) => !active.has(t.name) && !viaKernel(t)).map((t) => t.name);
        if (additions.length) this.pi.setActiveTools([...active, ...additions]);
        const after = new Set(this.pi.getActiveTools());
        for (const n of additions) if (after.has(n)) this.added.add(n);
        return {
          enabled: selected.filter((t) => !viaKernel(t) && after.has(t.name)).map((t) => t.name),
          viaEval: selected.filter(viaKernel).map((t) => t.name),
          unavailable: additions.filter((n) => !after.has(n)),
          executed: false,
        };
      }
      case 'reset':
        this.clear();
        return { reset: true };
      default:
        throw Error('Use status, list, describe, enable or reset.');
    }
  }
}
export function decodeResult(res: unknown) {
  if (!isMap(res)) throw Error('Empty T3 response');
  if (Array.isArray(res.content))
    for (const part of res.content) {
      if (!isMap(part) || part.type !== 'text' || typeof part.text !== 'string') continue;
      try {
        const parsed = JSON.parse(part.text);
        if (isMap(parsed)) return parsed;
      } catch {}
    }
  if (isMap(res.structuredContent) && !Array.isArray(res.structuredContent.content))
    return res.structuredContent;
  throw Error('T3 response did not contain an object');
}
