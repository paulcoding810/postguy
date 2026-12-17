import { isAbsolute, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { parseCurl, queryJsonPath, resolveTemplate, validateGraph } from '@postguy/core';
import { ExampleRequest, FLOW_HANDLES, FlowGraphInput, HTTP_METHODS, looksLikeCredential, newId, RequestDefinition, type CollectionTreeNode, type FlowStep, type KeyValue } from '@postguy/shared';
import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.ts';
import { changeLog, collections, requests } from '../../db/schema.ts';
import { HttpError } from '../../lib/errors.ts';
import { VERSION } from '../../lib/version.ts';
import { ancestry, createCollection, deleteCollection, effectiveAuth, getCollection, getTree, subtreeIds, updateCollection } from '../collections.ts';
import { buildContext } from '../context.ts';
import { activateEnvironment, createEnvironment, listEnvironments } from '../environments.ts';
import { createFlow, flowIsRunning, flowRoot, flowSnapshot, getExecution, getFlow, listFlows, runFlow, saveGraph, updateFlow, waitForExecution, type FlowSnapshot } from '../flows.ts';
import { getHistoryEntry, listHistory } from '../history.ts';
import { createExample, deleteExample, getExample, listExamples, renameExample } from '../examples.ts';
import { importOpenApi } from '../openapi.ts';
import { buildReport } from '../report.ts';
import { createRequest, deleteRequest, getRequest, updateRequest } from '../requests.ts';
import { getChange, recordChange, separately, withSource } from '../changelog.ts';
import { restoreChange } from '../changeRestore.ts';
import { notifyChange } from '../changes.ts';
import { send } from '../send.ts';
import { listVariables, replaceVariables, setVariable } from '../variables.ts';
import { getMcpSettings, markUntrusted } from '../settings.ts';
import { allKnownHosts, environmentFor, environmentForAction, hiddenSecrets, uploadGuard, mask, requirePermission, secretHostGuard, type Permission } from './policy.ts';

const BODY_LIMIT = 20_000;

const INSTRUCTIONS = `Postguy is the user's API client. Requests live in collections and folders and use {{variable}} references
(environment, collection, request and global variables) and {{RequestName.path}} references to remembered responses.
Secret values are always shown as •••••• unless the user allowed it for that environment; write {{name}} in a request and
Postguy fills it in when sending. Scripts you run see those secrets as •••••• too. Requests carrying a secret are only sent to hosts the user's saved requests already use.
Use list_requests to find requests, then send_request by id. To repeat a sequence of requests, build a flow with create_flow and run it with run_flow; in a flow, later steps should read a login token from the login step's response ({{Login.data.access_token}}) rather than the shared environment, so parallel runs don't use each other's login. To act as a particular user without changing the environment (for example when other sessions share it), pass variables to send_request, e.g. {"auth_token": "…"}, or {"auth_token": {"fromHistory": "<your login's historyId>", "path": "$.token"}} when the token is secret. Everything you send is labelled "MCP" in the user's history.
Deleting is a separate permission. Every deletion can be undone with restore_change and the changeId it returns;
tell the user what you deleted.`;

const PARALLEL_RUNS =
  " Runs that may overlap with other sessions should not pass a login token through the environment, which they share: later steps read it from the login step's response, e.g. {{Login.data.access_token}}, or a step script keeps it for this run with flow.set('auth_token', …).";

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean };

const MAX_DELETE_REQUESTS = 50;
const MAX_LOG_LINES = 200;
const MAX_MOVE = 50;
/** Requests checked for changed auth, host and variables in one move. */
const MAX_NOTED = 500;

const json = (value: unknown): Result => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });

const clip = (text: string | null) => (text && text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}… (${text.length - BODY_LIMIT} more characters)` : text);

function callVariables(db: Db, variables: Record<string, string | { fromHistory: string; path: string }>) {
  const runtime = new Map<string, unknown>();
  const secretKeys: string[] = [];
  const hidden: string[] = [];
  for (const [key, v] of Object.entries(variables)) {
    if (typeof v === 'string') {
      runtime.set(key, v);
      continue;
    }
    const entry = getHistoryEntry(db, v.fromHistory);
    const owner = listEnvironments(db).find((e) => e.id === entry.environmentId);
    if (owner?.mcpBlocked) throw new HttpError(403, `${key}: history entry ${v.fromHistory} belongs to "${owner.name}", which is not available to Claude`, 'mcp_environment_blocked');
    let json: unknown;
    try {
      json = JSON.parse(entry.responseBody ?? '');
    } catch {
      throw new HttpError(422, `${key}: history entry ${v.fromHistory} has no JSON response${entry.truncated ? ' (it was cut short when saved)' : ''}`, 'bad_variable');
    }
    const [found] = queryJsonPath(json, plainPath(v.path));
    if (typeof found !== 'string' && typeof found !== 'number') throw new HttpError(422, `${key}: no text or number at ${v.path} in history entry ${v.fromHistory}`, 'bad_variable');
    const value = String(found);
    if (!value) throw new HttpError(422, `${key}: the value at ${v.path} in history entry ${v.fromHistory} is empty`, 'bad_variable');
    runtime.set(key, value);
    secretKeys.push(key);
    hidden.push(value);
  }
  return { runtime, secretKeys, hidden };
}

const StepSpec = z.object({
  id: z.string().min(1).max(40).optional().describe('Your id for the step, used in connections. Without one, a step named like an existing step is that step; otherwise it gets a new id (s1, s2… in a new flow). An existing step keeps the scripts and overrides you leave out.'),
  name: z.string().min(1).max(100).describe('Unique in the flow; later steps read its response as {{Name.path}}'),
  kind: z.enum(['request', 'condition']).default('request'),
  requestId: z.string().optional().describe('Request steps: the saved request this step sends'),
  expression: z.string().optional().describe("Condition steps, e.g. {{$res.Login.status}} == 200 && {{Login.data.user.role}} != 'admin'"),
  failOnHttpError: z.boolean().optional().describe('Request steps: an HTTP error status fails the step (default true)'),
  url: z.string().optional().describe('Replaces the saved request\'s URL for this step'),
  params: z.record(z.string(), z.string()).optional().describe('Replaces the saved request\'s query parameters for this step'),
  headers: z.record(z.string(), z.string()).optional().describe('Replaces the saved request\'s headers for this step'),
  body: z.object({ mode: z.enum(['none', 'json', 'text']), raw: z.string().optional() }).optional().describe('Replaces the saved request\'s body for this step'),
  scripts: z.object({ pre: z.string().optional(), post: z.string().optional() }).optional().describe('Step scripts, run after the request\'s own; flow.set values reach later steps'),
});
type StepSpec = z.infer<typeof StepSpec>;
const ConnectionSpec = z.object({
  from: z.string(),
  to: z.string(),
  when: z.enum(FLOW_HANDLES).default('out').describe("'out' after the step, 'error' when it fails, 'true' or 'false' after a condition"),
});

function stepView(s: FlowStep) {
  const o = s.overrides;
  const pairs = (list: KeyValue[] | undefined) => list && Object.fromEntries(list.filter((p) => p.enabled !== false).map((p) => [p.key, p.value]));
  return {
    id: s.id,
    name: s.name,
    kind: s.kind,
    ...(s.kind === 'request' ? { requestId: s.requestId, failOnHttpError: s.failOnHttpError } : { expression: s.expression }),
    ...(o.url !== undefined && { url: o.url }),
    ...(o.params && { params: pairs(o.params) }),
    ...(o.headers && { headers: pairs(o.headers) }),
    ...(o.body && { body: { mode: o.body.mode, raw: o.body.raw } }),
    ...(o.auth && { auth: o.auth }),
    ...((s.scripts.pre || s.scripts.post) && { scripts: s.scripts }),
  };
}

/** Ids for Claude's steps: its own, else the existing step with that name, else a fresh one; never another step's id. */
function stepIds(steps: { id?: string; name: string }[], previous: FlowStep[] = []): string[] {
  const given = steps.flatMap((s) => (s.id ? [s.id] : []));
  const dup = given.find((id, i) => given.indexOf(id) !== i);
  if (dup) throw new HttpError(422, `Not saved: two steps have the id "${dup}"`, 'invalid_flow');
  const taken = new Set([...given]);
  const old = new Set(previous.map((p) => p.id));
  const byName = new Map(previous.map((p) => [p.name.trim().toLowerCase(), p.id]));
  return steps.map((s, i) => {
    if (s.id) return s.id;
    const named = byName.get(s.name.trim().toLowerCase());
    const fallback = `s${i + 1}`;
    const id = named && !taken.has(named) ? named : !taken.has(fallback) && !old.has(fallback) ? fallback : `s${newId(6)}`;
    taken.add(id);
    return id;
  });
}

const STEP_GAP = 140;

/** A canvas spot for a new step: under the step it follows, moved right until nothing overlaps. */
function freePosition(placed: { x: number; y: number }[], after: { x: number; y: number } | undefined) {
  const spot = after ? { x: after.x, y: after.y + STEP_GAP } : { x: 0, y: placed.length ? Math.max(...placed.map((p) => p.y)) + STEP_GAP : 0 };
  while (placed.some((p) => Math.abs(p.x - spot.x) < 260 && Math.abs(p.y - spot.y) < 110)) spot.x += 300;
  return spot;
}

/** Turns Claude's steps into a saved graph, keeping what an existing step had for fields left out. */
function buildGraph(db: Db, steps: StepSpec[], ids: string[], connections: z.infer<typeof ConnectionSpec>[], previous: FlowStep[] = []) {
  const before = new Map(previous.map((s) => [s.id, s]));
  for (const s of steps) if (s.requestId && !db.select({ id: requests.id }).from(requests).where(eq(requests.id, s.requestId)).get()) throw new HttpError(404, `No request ${s.requestId} for step "${s.name}"`, 'not_found');
  const built = steps.map((s, i) => {
    const old = before.get(ids[i]!);
    const overrides = { ...(old?.overrides ?? {}) };
    if (s.url !== undefined) overrides.url = s.url;
    if (s.params) overrides.params = kvs(s.params);
    if (s.headers) overrides.headers = kvs(s.headers);
    if (s.body) overrides.body = { mode: s.body.mode, raw: s.body.raw ?? '' };
    return {
      id: ids[i]!,
      name: s.name,
      kind: s.kind,
      requestId: s.kind === 'request' ? (s.requestId ?? old?.requestId ?? null) : null,
      expression: s.kind === 'condition' ? (s.expression ?? old?.expression ?? '') : '',
      failOnHttpError: s.failOnHttpError ?? old?.failOnHttpError ?? true,
      breakpoint: old?.breakpoint ?? false,
      overrides,
      scripts: { pre: s.scripts?.pre ?? old?.scripts.pre ?? '', post: s.scripts?.post ?? old?.scripts.post ?? '' },
      position: old?.position as { x: number; y: number } | undefined,
    };
  });
  const placed = built.flatMap((s) => (s.position ? [s.position] : []));
  for (const s of built) {
    if (s.position) continue;
    const from = connections.find((c) => c.to === s.id);
    s.position = freePosition(placed, built.find((b) => b.id === from?.from)?.position);
    placed.push(s.position);
  }
  const graph = FlowGraphInput.parse({ steps: built, connections: connections.map((c) => ({ id: newId(8), source: c.from, target: c.to, handle: c.when })) });
  const found = validateGraph(graph);
  const blocking = found.find((i) => i.structural);
  if (blocking) throw new HttpError(422, `Not saved: ${blocking.message}`, 'invalid_flow');
  const issues = found.map((i) => i.message);
  const targets = new Set(graph.connections.map((c) => c.target));
  for (const s of graph.steps.filter((st) => !targets.has(st.id)).slice(1))
    issues.push(`Step "${s.name}" has no incoming connection, so it doesn't run after any other step; pass connections to place it.`);
  return { graph, issues };
}

function lastFlowChange(db: Db, flowId: string): string | null {
  return db.select({ id: changeLog.id }).from(changeLog).where(and(eq(changeLog.entityType, 'flow'), eq(changeLog.entityId, flowId))).orderBy(desc(changeLog.updatedAt)).get()?.id ?? null;
}

function recordFlow(db: Db, flowId: string, before: FlowSnapshot | null) {
  const after = flowSnapshot(db, flowId)!;
  recordChange(db, { rootId: flowRoot(db, after), entityType: 'flow', entityId: flowId, label: after.name, action: before ? 'update' : 'create', before, after });
}

/** What history recorded as sent, for entries older than the written request: values filled in, secrets already hidden. */
function sentRequest(e: { method: string; url: string; request: { headers: Record<string, string>; body: string | null } }) {
  const type = Object.entries(e.request.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '';
  return ExampleRequest.parse({
    method: e.method,
    url: e.url,
    headers: Object.entries(e.request.headers).map(([key, value]) => ({ id: newId(8), key, value, enabled: true })),
    body: e.request.body === null ? { mode: 'none' } : { mode: /json/i.test(type) ? 'json' : 'text', raw: e.request.body },
  });
}

/** Paths that only pick values: a filter or expression could test a secret Claude may not read and reveal it bit by bit. */
function plainPath(path: string): string {
  if (/[?()]/.test(path)) throw new HttpError(422, `${path}: filters and expressions aren't allowed here; use a plain path such as $.data.items[*].id`, 'bad_path');
  return path;
}

function selectFrom(body: string | null, queries: string[]): string {
  let json: unknown;
  try {
    json = JSON.parse(body ?? '');
  } catch {
    return clip(`(select needs a JSON response; this one starts: ${(body ?? '').slice(0, 200)})`)!;
  }
  return clip(JSON.stringify(Object.fromEntries(queries.map((q) => [q, queryJsonPath(json, plainPath(q))])), null, 2))!;
}

const kvs = (record: Record<string, string> | undefined): KeyValue[] | undefined =>
  record && Object.entries(record).map(([key, value]) => ({ id: newId(8), key, value, enabled: true }));

/** Where Claude may upload from, said where it reads the file fields, so it needn't ask. */
function uploadNote(folder: string | null): string {
  return folder
    ? `Files must be inside the upload folder ${folder}; paths may be relative to it. Copy a file there first if it is elsewhere.`
    : 'No upload folder is set, so files cannot be uploaded; ask the user to choose one in Postguy (Settings → Claude → Upload folder).';
}

function requestFields(folder: string | null) {
  return {
    name: z.string().min(1).optional(),
    method: z.enum(HTTP_METHODS).optional(),
    url: z.string().optional().describe('May use {{variables}}, e.g. {{baseUrl}}/users/{{userId}}'),
    headers: z.record(z.string(), z.string()).optional().describe('Replaces all headers'),
    params: z.record(z.string(), z.string()).optional().describe('Query parameters; replaces all'),
    body: z
      .object({
        mode: z.enum(['none', 'json', 'text', 'urlencoded', 'form', 'binary']),
        raw: z.string().optional(),
        form: z.record(z.string(), z.string()).optional().describe('Text fields (urlencoded or form); with files, give the text fields too, since the form is replaced'),
        files: z
          .record(z.string(), z.union([z.string(), z.array(z.string()).min(1).max(20)]))
          .optional()
          .describe(`Form mode: field name → file path, or a list of paths to send several files under one name, e.g. {"files": ["a.jpg", "b.pdf"]}. ${uploadNote(folder)}`),
        file: z.string().optional().describe(`Binary mode: path of the file to send. ${uploadNote(folder)}`),
      })
      .optional(),
    scripts: z
      .object({ pre: z.string().optional(), post: z.string().optional() })
      .optional()
      .describe('Pre-request and post-response scripts (Postman pm.* API); a script left out stays as it is. Secrets read in scripts are ••••••.'),
  };
}
type BodyMode = 'none' | 'json' | 'text' | 'urlencoded' | 'form' | 'binary';
type RequestPatch = {
  name?: string;
  method?: (typeof HTTP_METHODS)[number];
  url?: string;
  headers?: Record<string, string>;
  params?: Record<string, string>;
  body?: { mode: BodyMode; raw?: string; form?: Record<string, string>; files?: Record<string, string | string[]>; file?: string };
  scripts?: { pre?: string; post?: string };
};

/** A file path as Claude gave it, made absolute against the upload folder when relative. */
const inFolder = (path: string, folder: string | null) => (folder && !isAbsolute(path) ? resolve(folder, path) : path);

function toPatch(p: RequestPatch, folder: string | null = null, current?: { pre: string; post: string }) {
  const b = p.body;
  if (b?.files && Object.keys(b.files).length && b.mode !== 'form') throw new HttpError(400, `files only go in a form body (mode: "form"), not "${b.mode}"`, 'bad_request');
  if (b?.file !== undefined && b.mode !== 'binary') throw new HttpError(400, `file only goes in a binary body (mode: "binary"), not "${b.mode}"`, 'bad_request');
  const form = b && [...(kvs(b.form) ?? []), ...Object.entries(b.files ?? {}).flatMap(([key, paths]) => (Array.isArray(paths) ? paths : [paths]).map((path) => ({ id: newId(8), key, value: '', enabled: true, type: 'file' as const, src: inFolder(path, folder) })))];
  return {
    ...(p.name !== undefined && { name: p.name }),
    ...(p.method !== undefined && { method: p.method }),
    ...(p.url !== undefined && { url: p.url }),
    ...(p.headers && { headers: kvs(p.headers) }),
    ...(p.params && { params: kvs(p.params) }),
    ...(p.scripts && { scripts: { pre: p.scripts.pre ?? current?.pre ?? '', post: p.scripts.post ?? current?.post ?? '' } }),
    ...(b && {
      body: {
        mode: b.mode,
        ...(b.raw !== undefined && { raw: b.raw }),
        ...(form?.length && { form }),
        ...(b.file !== undefined && { src: inFolder(b.file, folder) }),
      },
    }),
  };
}

/** A note for Claude when it stored something that looks like a credential as plain text. */
function plainCredentialNote(vars: { key: string; value: string; secret?: boolean }[]) {
  const keys = vars.filter((v) => !v.secret && looksLikeCredential(v.key, v.value)).map((v) => v.key);
  return keys.length ? { warning: `${keys.join(', ')} ${keys.length > 1 ? 'look' : 'looks'} like a credential stored as plain text; set it again with secret: true so it's masked.` } : {};
}

type SavedBody = RequestDefinition['body'];

const fileFields = (body: SavedBody | undefined): string[] =>
  body?.mode === 'binary' ? (body.src ? [body.src] : []) : body?.mode === 'form' ? (body.form ?? []).flatMap((f) => (f.type === 'file' && f.src ? [f.src] : [])) : [];

function approveFiles(db: Db, body: SavedBody): SavedBody {
  const paths = fileFields(body);
  if (!paths.length) return body;
  const check = uploadGuard(db);
  const approved = new Map(
    paths.map((path) => {
      const r = check(path);
      if ('error' in r) throw new HttpError(403, `Not saved: ${r.error}`, 'mcp_file_not_allowed');
      return [path, r.path] as const;
    }),
  );
  return body.mode === 'binary'
    ? { ...body, src: approved.get(body.src!)! }
    : { ...body, form: body.form?.map((f) => (f.type === 'file' && f.src ? { ...f, src: approved.get(f.src)! } : f)) };
}

function flatten(nodes: CollectionTreeNode[], path: string[] = []): { id: string; name: string; method: string; url: string; collectionId: string; folder: string }[] {
  return nodes.flatMap((n) => [
    ...n.requests.map((r) => ({ id: r.id, name: r.name, method: r.method, url: r.url, collectionId: n.id, folder: [...path, n.name].join(' / ') })),
    ...flatten(n.children, [...path, n.name]),
  ]);
}

/** The tools Claude sees. Each call checks the user's current permission, so changes in Postguy apply at once. */
export function createMcpServer(db: Db): McpServer {
  const folder = getMcpSettings(db).uploadFolder;
  const fields = requestFields(folder);
  const server = new McpServer({ name: 'postguy', version: VERSION }, { instructions: `${INSTRUCTIONS}\n${uploadNote(folder)}` });

  const tool = <S extends z.ZodRawShape>(
    name: string,
    need: Permission,
    description: string,
    inputSchema: S,
    handler: (args: z.infer<z.ZodObject<S>>) => Promise<unknown> | unknown,
  ) =>
    server.registerTool(
      name,
      { description, inputSchema, annotations: { readOnlyHint: need === 'read', destructiveHint: need === 'delete', openWorldHint: need === 'send' } },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (async (args: any) => {
        let hostsBefore: Set<string> | null = null;
        try {
          requirePermission(db, need);
          // A restore only brings back what the user had, so its hosts stay trusted.
          hostsBefore = (need === 'edit' && name !== 'restore_change') || need === 'send' ? allKnownHosts(db) : null;
          return json(await withSource('mcp', () => handler(args)));
        } catch (e) {
          return { isError: true, content: [{ type: 'text', text: (e as Error).message }] } satisfies Result;
        } finally {
          // Also after an error: a tool may have saved something before it failed.
          if (hostsBefore) markUntrusted(db, [...allKnownHosts(db)].filter((h) => !hostsBefore!.has(h)));
          if (need !== 'read') notifyChange({ origin: null, what: `mcp:${name}` });
        }
      }) as never,
    );

  // ---------- read ----------
  tool('list_requests', 'read', 'Lists saved requests with their folder, method and URL. Optionally filters by text.', { query: z.string().optional() }, ({ query }) => {
    const q = query?.toLowerCase();
    return flatten(getTree(db)).filter((r) => !q || `${r.folder} ${r.name} ${r.method} ${r.url}`.toLowerCase().includes(q));
  });

  tool('get_request', 'read', 'Shows a saved request in full: URL, params, headers, auth, body, scripts and the names of its saved examples. Secrets are masked.', { id: z.string() }, ({ id }) => {
    const r = getRequest(db, id);
    const examples = listExamples(db, id).map((e) => ({ id: e.id, name: e.name, status: e.status }));
    return mask({ ...r, examples }, hiddenSecrets(db, environmentFor(db)));
  });

  tool('list_environments', 'read', 'Lists environments and which one is active. Variables are not included; use get_variables.', {}, () =>
    listEnvironments(db).map((e) => ({
      id: e.id,
      name: e.name,
      kind: e.kind,
      active: e.isActive,
      availableToClaude: !e.mcpBlocked,
      secretValuesVisible: e.mcpRevealSecrets,
    })),
  );

  tool(
    'get_variables',
    'read',
    'Shows the variables a request or collection sees, with where each comes from (request, folder, environment, globals). Secret values are masked.',
    { requestId: z.string().optional(), collectionId: z.string().optional(), environment: z.string().optional().describe('Name or id; defaults to the active one') },
    ({ requestId, collectionId, environment }) => {
      const env = environmentFor(db, environment);
      const saved = requestId ? getRequest(db, requestId) : null;
      const cid = collectionId ?? saved?.collectionId ?? null;
      const { ctx } = buildContext(db, { collectionId: cid, requestId: saved?.id ?? null, environmentId: env?.id ?? null });
      const hidden = hiddenSecrets(db, env);
      return {
        environment: env?.name ?? null,
        variables: [...ctx.variables].map(([key, v]) => ({ key, source: v.source, secret: v.secret, value: mask(v.value, hidden) })),
      };
    },
  );

  tool('list_history', 'read', 'Lists recent sends, newest first.', { requestId: z.string().optional(), limit: z.number().int().min(1).max(50).default(20) }, ({ requestId, limit }) =>
    listHistory(db, { requestId, limit }),
  );

  tool('get_history_entry', 'read', 'Shows one past send: the request as sent and the response (body clipped). Secrets are masked.', { id: z.string() }, ({ id }) => {
    const h = getHistoryEntry(db, id);
    return mask({ ...h, responseBody: clip(h.responseBody) }, hiddenSecrets(db, null));
  });

  tool('list_flows', 'read', 'Lists flows (chains of requests).', {}, () => listFlows(db).map((f) => ({ id: f.id, name: f.name, collectionId: f.collectionId })));

  tool('get_flow', 'read', 'Shows a flow: its steps, their requests and how they connect.', { id: z.string() }, ({ id }) => {
    const f = getFlow(db, id);
    return mask(
      { id: f.id, name: f.name, collectionId: f.collectionId, settings: f.settings, steps: f.steps.map(stepView), connections: f.connections.map((c) => ({ from: c.source, to: c.target, when: c.handle })) },
      hiddenSecrets(db, environmentFor(db)),
    );
  });

  tool('get_flow_run', 'read', 'Shows the result of a flow run: each step, its status, response and test results.', { executionId: z.string() }, ({ executionId }) =>
    mask(buildReport(db, executionId), hiddenSecrets(db, null)),
  );

  tool(
    'decode_jwt',
    'read',
    "Decodes a JWT held in a variable and returns its header and claims (expiry, issuer, scopes). Never returns the token or its signature.",
    { variable: z.string(), requestId: z.string().optional(), collectionId: z.string().optional(), environment: z.string().optional() },
    ({ variable, requestId, collectionId, environment }) => {
      const env = environmentFor(db, environment);
      const saved = requestId ? getRequest(db, requestId) : null;
      const { ctx } = buildContext(db, { collectionId: collectionId ?? saved?.collectionId ?? null, requestId: saved?.id ?? null, environmentId: env?.id ?? null });
      const value = resolveTemplate(`{{${variable}}}`, ctx);
      if (value.unresolved.length) throw new HttpError(404, `No variable "${variable}" here`, 'not_found');
      const raw = value.value.replace(/^Bearer\s+/i, '').trim();
      const parts = raw.split('.');
      if (parts.length !== 3) throw new HttpError(422, `"${variable}" is not a JWT`, 'not_jwt');
      const decode = (p: string) => JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as Record<string, unknown>;
      try {
        const claims = decode(parts[1]!);
        const when = (n: unknown) => (typeof n === 'number' ? new Date(n * 1000).toISOString() : undefined);
        return { header: decode(parts[0]!), claims, expiresAt: when(claims.exp), expired: typeof claims.exp === 'number' ? claims.exp * 1000 < Date.now() : undefined, issuedAt: when(claims.iat) };
      } catch {
        throw new HttpError(422, `"${variable}" is not a JWT`, 'not_jwt');
      }
    },
  );

  // ---------- send ----------
  tool(
    'send_request',
    'send',
    'Sends a saved request (optionally with changes) or a new one, and returns the response, test results and script logs. Uses the given or active environment.',
    {
      requestId: z.string().optional(),
      ...fields,
      environment: z.string().optional().describe('Name or id. Defaults to the active one unless the user requires it to be named'),
      variables: z
        .record(z.string(), z.union([z.string(), z.object({ fromHistory: z.string(), path: z.string().min(1) })]))
        .optional()
        .describe(
          'Variables for this call only, above every other scope. Nothing is saved, so parallel sessions can act as different users. A value is a string, e.g. {"auth_token": "…"}, or {"fromHistory": historyId, "path": "$.auth_token"} to take it from a response Postguy already has; that value stays hidden from you and is treated as a secret.',
        ),
      select: z
        .array(z.string().min(1))
        .min(1)
        .max(20)
        .optional()
        .describe('JSONPath queries, e.g. ["$.lists[*].id", "$.total"], without filters or expressions. The body becomes {query: matches}, so large responses stay small.'),
    },
    async ({ requestId, environment, variables, select, ...patch }) => {
      if (patch.scripts) requirePermission(db, 'edit');
      const env = environmentForAction(db, environment);
      const saved = requestId ? getRequest(db, requestId) : null;
      if (!saved && !patch.url) throw new HttpError(400, 'Give a requestId, or a url for a new request', 'bad_request');
      const base = saved ?? { name: patch.name ?? 'Claude request', method: 'GET', url: '', collectionId: null };
      const def = RequestDefinition.parse({ ...base, ...toPatch(patch, getMcpSettings(db).uploadFolder, saved?.scripts) });
      select?.forEach(plainPath);
      const vars = variables && callVariables(db, variables);
      const res = await send(
        db,
        { requestId: saved?.id, collectionId: saved?.collectionId ?? null, environmentId: env?.id ?? null, request: def },
        {
          source: 'mcp',
          guard: secretHostGuard(db, env?.id ?? null),
          hideFromScripts: [...hiddenSecrets(db, env), ...(vars?.hidden ?? [])],
          fileGuard: uploadGuard(db),
          ...(vars && { runtime: vars.runtime, secretRuntime: vars.secretKeys }),
        },
      );
      const hidden = [...hiddenSecrets(db, env), ...(vars?.hidden ?? [])].sort((a, b) => b.length - a.length);
      const selected = select && res.status !== null && res.status < 400;
      const body = res.bodyEncoding === 'base64' ? `(binary, ${res.size} bytes, ${res.contentType ?? 'unknown type'})` : selected ? selectFrom(res.body, select) : clip(res.body);
      return mask(
        {
          historyId: res.historyId,
          request: res.request,
          status: res.status,
          statusText: res.statusText,
          ...(select && !selected && res.status !== null && { note: `select was not applied to a ${res.status} response; this is the whole body` }),
          error: res.error,
          timeMs: Math.round(res.timing.totalMs),
          headers: res.headers,
          body,
          unresolved: res.unresolved,
          tests: res.scripts.flatMap((s) => s.assertions.map((a) => ({ ok: a.ok, name: a.message, source: s.source }))),
          scriptErrors: res.scripts.filter((s) => s.error).map((s) => `${s.source}: ${s.error}`),
          logs: res.scripts.flatMap((s) => s.logs.map((l) => `${s.source} ${s.phase}${l.level === 'info' ? '' : ` ${l.level}`}: ${l.message}`)).slice(0, MAX_LOG_LINES),
        },
        hidden,
      );
    },
  );

  tool(
    'run_flow',
    'send',
    'Runs a flow and waits for it to finish (up to 2 minutes), then returns the run report. A flow runs once at a time; to run the same steps in parallel, copy it with get_flow and create_flow.' + PARALLEL_RUNS,
    {
      flowId: z.string(),
      environment: z.string().optional(),
      inputs: z
        .record(z.string(), z.string())
        .optional()
        .describe('Variables for this run only, above every other scope, e.g. {"suffix": "qa12"}. Steps read them as {{suffix}} or flow.get("suffix").'),
    },
    async ({ flowId, environment, inputs }) => {
      const env = environmentForAction(db, environment);
      if (flowIsRunning(flowId))
        throw new HttpError(409, 'This flow is already running. Wait for it to finish (get_flow_run shows its progress), or copy it with get_flow and create_flow to run the same steps in parallel.', 'busy');
      const exec = runFlow(
        db,
        flowId,
        env?.id ?? null,
        false,
        { source: 'mcp', guard: secretHostGuard(db, env?.id ?? null), hideFromScripts: hiddenSecrets(db, env), fileGuard: uploadGuard(db) },
        inputs,
      );
      await Promise.race([waitForExecution(exec.id), new Promise((r) => setTimeout(r, 120_000))]);
      const done = getExecution(db, exec.id);
      if (done.status === 'running' || done.status === 'paused') return { executionId: exec.id, status: done.status, note: 'Still running; check get_flow_run later.' };
      return mask(buildReport(db, exec.id), hiddenSecrets(db, env));
    },
  );

  // ---------- edit ----------
  tool(
    'create_request',
    'edit',
    'Saves a new request in a collection or folder.',
    { collectionId: z.string(), ...fields, name: z.string().min(1), url: z.string() },
    ({ collectionId, ...patch }) => {
      const env = environmentFor(db);
      const def = RequestDefinition.parse({ method: 'GET', ...toPatch(patch, getMcpSettings(db).uploadFolder) });
      return mask(createRequest(db, { ...def, body: approveFiles(db, def.body), collectionId }), hiddenSecrets(db, env));
    },
  );

  tool('update_request', 'edit', 'Changes a saved request. Only the given fields change; headers and params replace the existing ones.', { id: z.string(), ...fields }, ({ id, ...patch }) => {
    const env = environmentFor(db);
    const changes = toPatch(patch, getMcpSettings(db).uploadFolder, getRequest(db, id).scripts);
    const r = updateRequest(db, id, changes.body ? { ...changes, body: approveFiles(db, changes.body as SavedBody) } : changes);
    return mask(r, hiddenSecrets(db, env));
  });

  tool(
    'save_example',
    'edit',
    'Keeps a response Postguy already has as a named example on its saved request, with the request that produced it, including changes you sent it with. Give the historyId that send_request returned; it is copied on the server, so it never passes through you. Secret values are replaced by their {{variables}} or ••••••.',
    { historyId: z.string(), name: z.string().trim().min(1).max(200).describe('e.g. "200 – two lists" or "404 – unknown list"') },
    ({ historyId, name }) => {
      const entry = getHistoryEntry(db, historyId);
      if (!entry.requestId) throw new HttpError(400, "That response came from a request that isn't saved. Save the request, send it again, then save the example.", 'not_saved');
      const owner = listEnvironments(db).find((e) => e.id === entry.environmentId);
      if (owner?.mcpBlocked) throw new HttpError(403, `That response belongs to "${owner.name}", which is not available to Claude.`, 'mcp_environment_blocked');
      if (entry.status === null) throw new HttpError(400, 'That send got no response, so there is nothing to keep.', 'no_response');
      if (entry.responseBody === null) throw new HttpError(400, 'Only text responses can be saved here; save a binary response from the app.', 'binary');
      if (entry.truncated) throw new HttpError(400, 'Postguy kept only part of this response in history, so it would make an incomplete example. Save it from the app after sending.', 'truncated');
      const saved = getRequest(db, entry.requestId);
      const hidden = hiddenSecrets(db, null);
      const example = createExample(
        db,
        saved.id,
        {
          name,
          status: entry.status,
          statusText: entry.statusText,
          headers: entry.responseHeaders,
          contentType: entry.contentType,
          body: entry.responseBody,
          bodyEncoding: 'utf8',
          request: mask(entry.definition ?? sentRequest(entry), hidden),
        },
        { environmentId: entry.environmentId, alsoHide: hidden },
      );
      return { id: example.id, name: example.name, status: example.status, requestId: saved.id, request: saved.name };
    },
  );

  tool(
    'get_example',
    'read',
    'Shows a saved example: the request that produced it (as written, with {{variables}}) and its response. Use select to read only parts of a large JSON body. Secrets are masked.',
    {
      id: z.string(),
      select: z.array(z.string().min(1)).min(1).max(20).optional().describe('JSONPath queries on the response body, without filters, e.g. ["$.data.answer"]'),
    },
    ({ id, select }) => {
      select?.forEach(plainPath);
      const e = getExample(db, id);
      const body = e.bodyEncoding === 'base64' ? `(binary, ${e.contentType ?? 'unknown type'})` : select ? selectFrom(e.body, select) : clip(e.body);
      return mask({ id: e.id, name: e.name, requestId: e.requestId, request: e.request, status: e.status, statusText: e.statusText, headers: e.headers, body }, hiddenSecrets(db, null));
    },
  );

  tool('delete_example', 'delete', 'Deletes one saved example. It can be brought back with restore_change and the returned changeId.', { id: z.string() }, ({ id }) => {
    const e = getExample(db, id);
    deleteExample(db, id);
    const changeId =
      db.select({ id: changeLog.id }).from(changeLog).where(and(eq(changeLog.entityId, id), eq(changeLog.entityType, 'example'), eq(changeLog.action, 'delete'))).orderBy(desc(changeLog.updatedAt)).get()?.id ?? null;
    return { deleted: e.name, requestId: e.requestId, changeId, undo: 'The user can bring it back from Change history or Activity, or call restore_change.' };
  });

  tool('rename_example', 'edit', 'Renames a saved example.', { id: z.string(), name: z.string().trim().min(1).max(200) }, ({ id, name }) => {
    const e = renameExample(db, id, name);
    return { id: e.id, name: e.name };
  });

  tool(
    'import_curl',
    'edit',
    'Saves a cURL command as a new request in a collection or folder.',
    { collectionId: z.string(), command: z.string(), name: z.string().optional() },
    ({ collectionId, command, name }) => {
      const env = environmentFor(db);
      const parsed = parseCurl(command);
      const r = createRequest(db, { ...parsed.request, body: approveFiles(db, parsed.request.body), ...(name && { name }), collectionId });
      return { request: mask(r, hiddenSecrets(db, env)), warnings: parsed.warnings };
    },
  );

  tool(
    'import_collection',
    'edit',
    'Imports an OpenAPI/Swagger spec, a Postman or Postguy collection, or a HAR recording, from text or a URL, as a new collection.',
    { content: z.string().optional(), url: z.string().url().optional(), name: z.string().optional() },
    async ({ content, url, name }) => {
      if (!content && !url) throw new HttpError(400, 'Give content or a url', 'bad_request');
      const res = await importOpenApi(db, url ? { sourceType: 'url', url, name } : { sourceType: 'paste', content, name });
      const cleared = clearOutsideFiles(res.collectionId);
      const warnings = cleared.length ? [...res.warnings, `File paths outside the upload folder were cleared in: ${cleared.join(', ')}.`] : res.warnings;
      return { kind: res.kind, name: res.name, collectionId: res.collectionId, requestCount: res.requestCount, warnings };
    },
  );

  const clearOutsideFiles = (collectionId: string): string[] => {
    const check = uploadGuard(db);
    const ids = subtreeIds(db, collectionId);
    const rows = db.select({ id: requests.id }).from(requests).where(inArray(requests.collectionId, ids)).all();
    return rows.flatMap(({ id }) => {
      const r = getRequest(db, id);
      if (!fileFields(r.body).some((path) => 'error' in check(path))) return [];
      const keep = (path: string) => !('error' in check(path));
      const body: SavedBody =
        r.body.mode === 'binary' ? { ...r.body, src: '' } : { ...r.body, form: r.body.form?.map((f) => (f.type === 'file' && f.src && !keep(f.src) ? { ...f, src: '' } : f)) };
      updateRequest(db, id, { body });
      return [r.name];
    });
  };

  // ---------- folders ----------
  tool('list_folders', 'read', 'Lists collections and folders as a tree, with ids and request counts, including empty folders.', {}, () => {
    const walk = (nodes: CollectionTreeNode[]): unknown[] =>
      nodes.map((n) => ({ id: n.id, name: n.name, kind: n.kind, requests: n.requests.length, ...(n.children.length && { folders: walk(n.children) }) }));
    return walk(getTree(db));
  });

  tool(
    'create_flow',
    'edit',
    'Saves a new flow: steps that send saved requests or branch on a condition, and the connections between them. Show it to the user with run_flow or get_flow.' + PARALLEL_RUNS,
    {
      name: z.string().min(1),
      collectionId: z.string().optional().describe('Collection the flow belongs to'),
      steps: z.array(StepSpec).min(1).max(100),
      connections: z.array(ConnectionSpec).max(500).optional().describe('Defaults to a chain: each step after the previous one'),
      stopOnError: z.boolean().optional().describe('Stop the run when a step fails and has no error connection (default true)'),
    },
    ({ name, collectionId, steps, connections, stopOnError }) => {
      const env = environmentFor(db);
      const ids = stepIds(steps);
      const chain = ids.slice(1).map((id, i) => ({ from: ids[i]!, to: id, when: 'out' as const }));
      const { graph, issues } = buildGraph(db, steps, ids, connections ?? chain);
      const flow = separately(() =>
        db.transaction(() => {
          const f = createFlow(db, { name, collectionId: collectionId ?? null, description: null });
          if (stopOnError === false) updateFlow(db, f.id, { settings: { stopOnError: false } });
          saveGraph(db, f.id, graph);
          recordFlow(db, f.id, null);
          return getFlow(db, f.id);
        }),
      );
      return mask(
        { id: flow.id, name: flow.name, steps: flow.steps.map(stepView), connections: flow.connections.map((c) => ({ from: c.source, to: c.target, when: c.handle })), issues, changeId: lastFlowChange(db, flow.id) },
        hiddenSecrets(db, env),
      );
    },
  );

  tool(
    'update_flow',
    'edit',
    'Changes a flow. Given steps replace all steps (a step with an existing id keeps the scripts and overrides you leave out); given connections replace all connections. Undo with restore_change and the returned changeId.',
    {
      id: z.string(),
      name: z.string().min(1).optional(),
      steps: z.array(StepSpec).min(1).max(100).optional(),
      connections: z
        .array(ConnectionSpec)
        .max(500)
        .optional()
        .describe('Left out: connections between steps that still exist are kept, and a new step is left unconnected (issues says so). When adding a step, pass all connections.'),
      stopOnError: z.boolean().optional(),
    },
    ({ id, name, steps, connections, stopOnError }) => {
      const env = environmentFor(db);
      const before = flowSnapshot(db, id);
      if (!before) throw new HttpError(404, 'Flow not found', 'not_found');
      if (flowIsRunning(id)) throw new HttpError(409, 'The flow is running; wait for it to finish', 'busy');
      const current = steps ?? before.steps.map((s) => ({ id: s.id, name: s.name, kind: s.kind }));
      const ids = stepIds(current, before.steps);
      const present = new Set(ids);
      const kept = before.connections.filter((c) => present.has(c.source) && present.has(c.target)).map((c) => ({ from: c.source, to: c.target, when: c.handle }));
      const { graph, issues } = buildGraph(db, current as StepSpec[], ids, connections ?? kept, before.steps);
      const flow = separately(() =>
        db.transaction(() => {
          if (name !== undefined || stopOnError !== undefined) updateFlow(db, id, { ...(name !== undefined && { name }), ...(stopOnError !== undefined && { settings: { stopOnError } }) });
          saveGraph(db, id, graph);
          recordFlow(db, id, before);
          return getFlow(db, id);
        }),
      );
      return mask(
        { id: flow.id, name: flow.name, steps: flow.steps.map(stepView), connections: flow.connections.map((c) => ({ from: c.source, to: c.target, when: c.handle })), issues, changeId: lastFlowChange(db, id) },
        hiddenSecrets(db, env),
      );
    },
  );

  tool(
    'create_folder',
    'edit',
    'Creates a folder inside a collection or folder, or a new top-level collection when parentId is left out.',
    { name: z.string().min(1), parentId: z.string().optional().describe('Collection or folder id; omit for a new collection') },
    ({ name, parentId }) => {
      const c = createCollection(db, { name, parentId: parentId ?? null });
      return { id: c.id, name: c.name, kind: c.kind, parentId: c.parentId };
    },
  );

  tool('rename_folder', 'edit', 'Renames a collection or folder.', { id: z.string(), name: z.string().min(1) }, ({ id, name }) => {
    const c = updateCollection(db, id, { name });
    return { id: c.id, name: c.name };
  });

  tool(
    'move',
    'edit',
    `Moves requests and folders into a collection or folder, or folders to the top level as their own collections. Give one id or up to ${MAX_MOVE} ids in all; every one is checked first and nothing moves unless all can. Reports when a request, including one inside a moved folder, will use different auth, a different host, or a variable that isn't defined in its new place.`,
    {
      id: z.string().min(1).optional().describe('One request, folder or collection id'),
      ids: z.array(z.string().min(1)).max(MAX_MOVE).optional().describe('Several ids, moved together'),
      to: z.string().min(1).nullable().optional().describe('Destination collection or folder id; null or omitted moves folders to the top level'),
    },
    ({ id, ids, to }) => {
      const list = [...new Set([...(id ? [id] : []), ...(ids ?? [])])];
      if (!list.length) throw new HttpError(400, 'Give an id or ids to move', 'bad_request');
      if (list.length > MAX_MOVE) throw new HttpError(400, `Move at most ${MAX_MOVE} items at once; this call has ${list.length}.`, 'mcp_move_too_many');
      const target = to ?? null;
      if (target) getCollection(db, target);

      const problems: string[] = [];
      type Item = { id: string; kind: 'request' | 'folder'; stays: boolean };
      const items = list.flatMap((itemId): Item[] => {
        const req = db.select({ id: requests.id, collectionId: requests.collectionId }).from(requests).where(eq(requests.id, itemId)).get();
        if (req) {
          if (!target) problems.push(`${itemId}: a request has to go into a collection or folder`);
          return [{ id: itemId, kind: 'request', stays: req.collectionId === target }];
        }
        const col = db.select({ id: collections.id, parentId: collections.parentId }).from(collections).where(eq(collections.id, itemId)).get();
        if (!col) {
          problems.push(`${itemId}: no such request or folder`);
          return [];
        }
        if (target && subtreeIds(db, itemId).includes(target)) problems.push(`${itemId}: cannot move a folder into itself or one of its own folders`);
        return [{ id: itemId, kind: 'folder', stays: col.parentId === target }];
      });
      if (problems.length) throw new HttpError(400, `Nothing was moved. ${problems.join('; ')}.`, 'mcp_move_invalid');

      const where = target ? folderPath(target) : '(top level)';
      const moving = items.filter((i) => !i.stays);
      // Every request whose context can change: those moved directly and those inside moved folders.
      const affected = new Set<string>();
      for (const i of moving) {
        if (i.kind === 'request') affected.add(i.id);
        else for (const r of db.select({ id: requests.id }).from(requests).where(inArray(requests.collectionId, subtreeIds(db, i.id))).all()) affected.add(r.id);
      }
      const before = new Map([...affected].slice(0, MAX_NOTED).map((r) => [r, requestView(r)]));
      const started = Date.now();
      const moved = db.transaction(() =>
        separately(() =>
          moving.map((item) => {
            if (item.kind === 'request') {
              const r = updateRequest(db, item.id, { collectionId: target! });
              return { id: r.id, name: r.name, kind: 'request', changeId: moveChange(r.id, started) };
            }
            const c = updateCollection(db, item.id, { parentId: target });
            return { id: c.id, name: c.name, kind: c.kind, changeId: moveChange(c.id, started), ...(c.parentId && c.auth.type !== 'inherit' && { keepsAuth: c.auth.type }) };
          }),
        ),
      );

      // Group what changed, so a batch gets one readable summary.
      const groups = new Map<string, string[]>();
      for (const [reqId, was] of before) for (const n of moveNotes(was, requestView(reqId))) groups.set(n, [...(groups.get(n) ?? []), getRequest(db, reqId).name]);
      const notes = [
        ...[...groups].map(([n, names]) => (affected.size === 1 ? n : `${n} (${names.length === 1 ? names[0] : `${names.length} requests: ${names.slice(0, 10).join(', ')}${names.length > 10 ? '…' : ''}`})`)),
        ...moved.filter((m) => 'keepsAuth' in m).map((m) => `"${m.name}" keeps its own auth (${(m as { keepsAuth: string }).keepsAuth}), so its requests don't use the auth of the folders above it; set it to inherit to use theirs.`),
        ...(affected.size > MAX_NOTED ? [`Only the first ${MAX_NOTED} of ${affected.size} affected requests were checked for changes.`] : []),
      ];
      const stayed = items.filter((i) => i.stays).map((i) => i.id);
      const already = stayed.length ? { alreadyThere: stayed, note: 'Items already in that place were left alone and have no changeId.' } : {};
      if (list.length === 1) {
        const m = moved[0];
        return m ? { moved: m.name, kind: m.kind, to: where, changeId: m.changeId, notes } : { moved: null, to: where, ...already, notes };
      }
      return { moved: moved.map(({ keepsAuth: _k, ...m }: { keepsAuth?: string } & (typeof moved)[number]) => m), to: where, ...already, notes, undo: 'restore_change with these changeIds puts them all back.' };
    },
  );

  /** The entry this move just recorded, never an older change to the same item. */
  const moveChange = (entityId: string, since: number) =>
    db
      .select({ id: changeLog.id })
      .from(changeLog)
      .where(and(eq(changeLog.entityId, entityId), eq(changeLog.source, 'mcp'), gte(changeLog.createdAt, since)))
      .orderBy(desc(changeLog.createdAt))
      .get()?.id ?? null;

  /** What a request will actually use: its auth type and the URL with variables resolved. */
  const requestView = (id: string) => {
    const r = getRequest(db, id);
    const { ctx } = buildContext(db, { collectionId: r.collectionId, requestId: id });
    const url = resolveTemplate(r.url, ctx);
    return { auth: effectiveAuth(db, r.collectionId, r.auth).type, origin: originOf(url.unresolved.length ? '' : url.value), unresolved: url.unresolved };
  };
  const originOf = (url: string) => {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  };
  const moveNotes = (a: ReturnType<typeof requestView>, b: ReturnType<typeof requestView>) => [
    ...(a.auth !== b.auth ? [`Auth changes from ${a.auth} to ${b.auth}.`] : []),
    ...(a.origin !== b.origin && b.origin ? [`It now goes to ${b.origin} instead of ${a.origin ?? 'an unresolved URL'}.`] : []),
    ...b.unresolved.filter((u) => !a.unresolved.includes(u)).map((u) => `{{${u}}} is not defined here.`),
  ];
  const folderPath = (id: string) =>
    ancestry(db, id)
      .reverse()
      .map((c) => c.name)
      .join(' / ');

  // ---------- delete ----------
  /** The change that recorded a deletion, so Claude can hand back a way to undo it. */
  const deletionOf = (entityId: string) =>
    db
      .select({ id: changeLog.id })
      .from(changeLog)
      .where(and(eq(changeLog.entityId, entityId), eq(changeLog.action, 'delete')))
      .orderBy(desc(changeLog.updatedAt))
      .get()?.id ?? null;

  tool('delete_request', 'delete', 'Deletes one saved request. It can be brought back with restore_change and the returned changeId.', { id: z.string() }, ({ id }) => {
    const r = getRequest(db, id);
    deleteRequest(db, id);
    return { deleted: r.name, changeId: deletionOf(id), undo: `The user can bring it back from Change history (“Bring back”), or call restore_change.` };
  });

  tool(
    'delete_folder',
    'delete',
    `Deletes one folder or collection with everything in it, up to ${MAX_DELETE_REQUESTS} requests. It can be brought back with restore_change and the returned changeId.`,
    { id: z.string() },
    ({ id }) => {
      const c = getCollection(db, id);
      const ids = subtreeIds(db, id);
      const count = db.select({ id: requests.id }).from(requests).where(inArray(requests.collectionId, ids)).all().length;
      if (count > MAX_DELETE_REQUESTS)
        throw new HttpError(409, `"${c.name}" holds ${count} requests; Claude may delete at most ${MAX_DELETE_REQUESTS} at once. Delete its subfolders one by one, or ask the user to delete it.`, 'mcp_delete_too_large');
      deleteCollection(db, id);
      return {
        deleted: c.name,
        kind: c.parentId ? 'folder' : 'collection',
        requests: count,
        changeId: deletionOf(id),
        undo: c.parentId ? 'The user can bring it back from the collection’s Change history, or call restore_change.' : 'The user can bring it back from Recently deleted, or call restore_change.',
      };
    },
  );

  tool(
    'restore_change',
    'edit',
    'Undoes changes from the change history: brings back deleted requests, folders or collections, or restores the version before an edit or move. Give one changeId or several; the newest are undone first.',
    { changeId: z.string().optional(), changeIds: z.array(z.string()).max(200).optional() },
    ({ changeId, changeIds }) => {
      const list = [...new Set([...(changeId ? [changeId] : []), ...(changeIds ?? [])])];
      if (!list.length) throw new HttpError(400, 'Give a changeId or changeIds', 'bad_request');
      const found = list.map((cid) => ({ cid, change: getChange(db, cid) }));
      if (list.length === 1) {
        if (!found[0]!.change) throw new HttpError(404, 'No such change', 'not_found');
        return restoreChange(db, list[0]!);
      }
      const order = found.filter((f) => f.change).sort((a, b) => b.change!.updatedAt - a.change!.updatedAt);
      const results = order.map(({ cid }) => {
        try {
          return { changeId: cid, message: restoreChange(db, cid).message };
        } catch (e) {
          return { changeId: cid, error: (e as Error).message };
        }
      });
      return [...results, ...found.filter((f) => !f.change).map((f) => ({ changeId: f.cid, error: 'No such change' }))];
    },
  );

  tool(
    'set_variable',
    'edit',
    'Sets a variable on an environment (name or id), a collection or folder (id), a request (id) or globals. Secret values can be written but are never shown back.',
    {
      scope: z.enum(['environment', 'collection', 'request', 'global']),
      owner: z.string().optional().describe('Environment name/id, collection id or request id; not needed for global'),
      key: z.string().min(1),
      value: z.string(),
      secret: z.boolean().optional(),
    },
    ({ scope, owner, key, value, secret }) => {
      let ownerId: string;
      if (scope === 'global') ownerId = listEnvironments(db).find((e) => e.kind === 'global')!.id;
      else if (scope === 'environment') {
        const env = environmentForAction(db, owner ?? null);
        if (!env) throw new HttpError(400, 'No environment given and none is active', 'bad_request');
        ownerId = env.id;
      } else if (!owner) throw new HttpError(400, `Give the ${scope} id as owner`, 'bad_request');
      else ownerId = owner;
      const v = setVariable(db, scope, ownerId, key, value, secret);
      return { key: v.key, scope, secret: v.isSecret, value: v.isSecret ? '••••••' : v.value, ...plainCredentialNote([{ key: v.key, value: v.value, secret: v.isSecret }]) };
    },
  );

  const newEnvironment = (name: string, vars: { key: string; value: string; isSecret: boolean; enabled: boolean }[], activate?: boolean) => {
    if (listEnvironments(db).some((e) => e.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, `An environment called "${name}" already exists`, 'conflict');
    const env = db.transaction(() => {
      const created = createEnvironment(db, name);
      if (vars.length) replaceVariables(db, 'environment', created.id, vars);
      return created;
    });
    if (activate) activateEnvironment(db, env.id);
    return env;
  };

  tool(
    'create_environment',
    'edit',
    'Creates an environment, optionally with variables, and can make it active. Secret values can be written but are never shown back.',
    {
      name: z.string().min(1),
      variables: z.array(z.object({ key: z.string().min(1), value: z.string(), secret: z.boolean().optional() })).optional(),
      activate: z.boolean().optional(),
    },
    ({ name, variables: vars = [], activate }) => {
      const env = newEnvironment(
        name,
        vars.map((v) => ({ key: v.key, value: v.value, isSecret: !!v.secret, enabled: true })),
        activate,
      );
      return {
        id: env.id,
        name: env.name,
        active: !!activate,
        variables: vars.map((v) => ({ key: v.key, secret: !!v.secret, value: v.secret ? '••••••' : v.value })),
        ...plainCredentialNote(vars),
      };
    },
  );

  tool(
    'clone_environment',
    'edit',
    "Copies an environment's variables into a new one. Non-secret values are copied unless values is false; secret values are left empty for the user to fill in.",
    { from: z.string().describe('Environment name or id'), name: z.string().min(1), values: z.boolean().default(true), activate: z.boolean().optional() },
    ({ from, name, values, activate }) => {
      const source = environmentFor(db, from)!;
      const vars = listVariables(db, source.kind === 'global' ? 'global' : 'environment', source.id, true).map((v) => ({ key: v.key, value: values && !v.isSecret ? v.value : '', isSecret: v.isSecret, enabled: v.enabled }));
      const env = newEnvironment(name, vars, activate);
      const blank = vars.filter((v) => v.isSecret).map((v) => v.key);
      return {
        id: env.id,
        name: env.name,
        active: !!activate,
        variables: vars.map((v) => ({ key: v.key, secret: v.isSecret, value: v.isSecret ? '' : v.value })),
        ...(blank.length && { note: `Secret values were left empty; ask the user to fill them in Postguy: ${blank.join(', ')}.` }),
      };
    },
  );

  tool('set_active_environment', 'edit', 'Makes an environment active (by name or id), or none.', { environment: z.string().nullable() }, ({ environment }) => {
    const env = environment ? environmentFor(db, environment) : null;
    activateEnvironment(db, env?.id ?? null);
    return { active: env?.name ?? null };
  });

  return server;
}
