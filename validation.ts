export type ObjectMap = Record<string, unknown>;
export function isMap(v: unknown): v is ObjectMap {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
export function required(v: unknown, label: string, max = 200) {
  if (typeof v !== 'string' || !v.trim() || v.length > max || v.includes('\0'))
    throw Error('Invalid ' + label);
  return v.trim();
}
export function name(v: unknown, label: string) {
  const s = required(v, label, 96);
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}._-]*$/u.test(s))
    throw Error('Use letters, numbers, underscores, dots and hyphens for ' + label);
  return s;
}
export function list(v: unknown, label: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw Error('Expected array of ' + label);
  const ids = v.map((x) => name(x, label));
  if (ids.length !== new Set(ids).size) throw Error('Duplicate ' + label);
  return ids;
}
export function fields(obj: ObjectMap, allowed: string[]) {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) throw Error('Unsupported fields: ' + extra.join(', '));
}
