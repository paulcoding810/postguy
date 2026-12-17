import type { ChangeEntry, KeyValue } from '@postguy/shared';

type Obj = Record<string, any>;

const pairs = (title: string, list: KeyValue[] | undefined) =>
  list?.length ? [`${title}:`, ...list.map((p) => `  ${p.enabled === false ? '(off) ' : ''}${p.key} = ${p.value}`)] : [];

function auth(a: Obj | undefined): string[] {
  if (!a || a.type === 'inherit') return ['Auth: inherit'];
  if (a.type === 'none') return ['Auth: none'];
  const fields = Object.entries(a)
    .filter(([k, v]) => k !== 'type' && v !== undefined && v !== '' && typeof v !== 'object')
    .map(([k, v]) => `  ${k} = ${v}`);
  return [`Auth: ${a.type}`, ...fields];
}

function scripts(s: Obj | undefined): string[] {
  const out: string[] = [];
  if (s?.pre?.trim()) out.push('Pre-request script:', ...s.pre.trimEnd().split('\n').map((l: string) => `  ${l}`));
  if (s?.post?.trim()) out.push('Post-response script:', ...s.post.trimEnd().split('\n').map((l: string) => `  ${l}`));
  return out;
}

const variables = (list: Obj[] | undefined) =>
  list?.length ? ['Variables:', ...list.map((v) => `  ${v.enabled === false ? '(off) ' : ''}${v.key} = ${v.value}${v.isSecret ? ' (secret)' : ''}`)] : [];

function flowText(f: Obj): string {
  const names = new Map<string, string>((f.steps ?? []).map((s: Obj) => [s.id, s.name]));
  const lines = [`Name: ${f.name}`, ...(f.description ? [`Description: ${f.description}`] : []), `Stop on error: ${f.settings?.stopOnError === false ? 'no' : 'yes'}`];
  for (const s of f.steps ?? []) {
    lines.push(`Step “${s.name}” (${s.kind}${s.kind === 'request' ? `, request ${s.requestId ?? 'none'}` : ''})`);
    if (s.kind === 'condition' && s.expression) lines.push(`  If: ${s.expression}`);
    const o = s.overrides ?? {};
    if (o.url) lines.push(`  URL: ${o.url}`);
    lines.push(...pairs('  Params', o.params), ...pairs('  Headers', o.headers));
    if (o.body?.raw) lines.push(`  Body (${o.body.mode}):`, ...String(o.body.raw).split('\n').map((l) => `    ${l}`));
    if (s.failOnHttpError === false) lines.push('  Carries on after an HTTP error');
    lines.push(...scripts(s.scripts).map((l) => `  ${l}`));
  }
  for (const c of f.connections ?? []) lines.push(`${names.get(c.source) ?? c.source} → ${names.get(c.target) ?? c.target}${c.handle && c.handle !== 'out' ? ` (${c.handle})` : ''}`);
  return lines.join('\n');
}

/** A readable text form of one side of a change, for diffing. */
export function changeText(entry: ChangeEntry, side: 'before' | 'after'): string {
  const snap = entry[side] as Obj | null;
  if (!snap) return '';
  if (entry.entityType === 'variables' || entry.entityType === 'environment') return variables(snap as Obj[]).join('\n') || '(no variables)';
  if (entry.entityType === 'active-environment') return `Active environment: ${(snap as Obj).name}`;
  if (entry.entityType === 'flow') return flowText(snap);
  if (entry.entityType === 'example') {
    const r = (snap.request ?? {}) as Obj;
    const body = String(snap.body ?? '');
    return [
      `Name: ${snap.name}`,
      `Status: ${[snap.status, snap.statusText].filter(Boolean).join(' ') || 'none'}`,
      `Request: ${r.method ?? ''} ${r.url ?? ''}`.trimEnd(),
      ...(r.body?.raw ? ['Request body:', ...String(r.body.raw).split('\n').map((l: string) => `  ${l}`)] : []),
      ...(snap.bodyEncoding === 'base64' ? ['Response body: (binary)'] : ['Response body:', ...body.slice(0, 4000).split('\n').map((l: string) => `  ${l}`)]),
    ].join('\n');
  }
  if (entry.entityType === 'request') {
    const r = snap.request as Obj;
    const body = r.body as Obj | undefined;
    return [
      `${r.method} ${r.url}`,
      `Name: ${r.name}`,
      ...(r.description ? [`Description: ${r.description}`] : []),
      ...pairs('Params', r.params),
      ...pairs('Path variables', r.pathParams),
      ...pairs('Headers', r.headers),
      ...auth(r.auth),
      ...(body && body.mode !== 'none'
        ? [
            `Body (${body.mode}):`,
            ...(body.raw ? body.raw.split('\n').map((l: string) => `  ${l}`) : []),
            ...(body.operationName ? [`  Operation: ${body.operationName}`] : []),
            ...(body.variables?.trim() ? ['  Variables:', ...body.variables.split('\n').map((l: string) => `    ${l}`)] : []),
            ...pairs('  Fields', body.form),
          ]
        : []),
      ...scripts(snap.scripts),
      ...variables(snap.variables),
      ...(snap.examples?.length ? ['Examples:', ...snap.examples.map((e: Obj) => `  ${e.name}${e.status ? ` (${e.status})` : ''}`)] : []),
    ].join('\n');
  }
  const c = snap.collection as Obj;
  const lines = [`Name: ${c.name}`, ...(c.description ? [`Description: ${c.description}`] : []), ...auth(c.auth), ...scripts(snap.scripts), ...variables(snap.variables)];
  const count = (s: Obj): number => (s.requests?.length ?? 0) + (s.folders ?? []).reduce((n: number, f: Obj) => n + count(f), 0);
  if (snap.requests || snap.folders) lines.push(`Contained ${count(snap)} request(s) in ${(snap.folders ?? []).length} folder(s)`);
  return lines.join('\n');
}
