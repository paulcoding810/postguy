import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { redactAuth } from '@postguy/core';
import type { Auth, ChangeEntry, RequestDefinition, ResponseExample } from '@postguy/shared';
import type { Db } from '../db/client.ts';
import { changeLog, collections, environments, flows, flowSteps, requests, responseExamples } from '../db/schema.ts';
import { HttpError, notFound } from '../lib/errors.ts';
import {
  collectionSnapshot,
  getChange,
  recordChange,
  requestSnapshot,
  rootIdOf,
  withSource,
  type CollectionSnapshot,
  type RequestSnapshot,
} from './changelog.ts';
import { createCollection, updateCollection } from './collections.ts';
import { createRequest, updateRequest } from './requests.ts';
import { flowIsRunning, flowRoot, flowSnapshot, saveGraph, updateFlow, type FlowSnapshot } from './flows.ts';
import { activateEnvironment } from './environments.ts';
import { copyExamples, createExample, examplesOf } from './examples.ts';
import { replaceVariables } from './variables.ts';

const MASK = '••••••';

const exists = (db: Db, table: typeof collections | typeof requests, id: string) => !!db.select({ id: table.id }).from(table).where(eq(table.id, id)).get();

/** Secret variable values and auth credentials are never sent to the app in history entries. */
export function maskSnapshot(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSnapshot);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'auth' && v && typeof v === 'object' && 'type' in v) out[k] = redactAuth(v as Auth);
    else if (k === 'variables' && Array.isArray(v)) out[k] = v.map((x) => (x?.isSecret ? { ...x, value: MASK } : x));
    else if (k === 'examples' && Array.isArray(v)) out[k] = v.map((x) => ({ name: x?.name, status: x?.status }));
    else out[k] = maskSnapshot(v);
  }
  return out;
}

const maskVars = (v: unknown) => (Array.isArray(v) ? v.map((x) => (x?.isSecret ? { ...x, value: MASK } : x)) : v);

export function toEntry(row: NonNullable<ReturnType<typeof getChange>>): ChangeEntry {
  // Variable entries are bare lists of variables, so their secrets are masked here rather than by key.
  const isList = row.entityType === 'variables' || row.entityType === 'environment';
  const mask = isList ? maskVars : maskSnapshot;
  return { ...row, before: mask(row.before), after: mask(row.after), restorable: row.action !== 'create' };
}

function definition(snap: RequestSnapshot): RequestDefinition & { description: string | null } {
  const r = snap.request as Record<string, unknown>;
  return {
    name: r.name as string,
    description: (r.description as string | null) ?? null,
    method: r.method as RequestDefinition['method'],
    url: r.url as string,
    params: r.params as RequestDefinition['params'],
    pathParams: (r.pathParams as RequestDefinition['pathParams']) ?? [],
    headers: r.headers as RequestDefinition['headers'],
    auth: r.auth as RequestDefinition['auth'],
    body: r.body as RequestDefinition['body'],
    settings: (r.settings as RequestDefinition['settings']) ?? {},
    scripts: snap.scripts,
  };
}

/** Puts a request back as it was in `snap`, recreating it with its old id if it was deleted. */
function restoreRequest(db: Db, snap: RequestSnapshot) {
  const id = snap.request.id;
  if (!exists(db, collections, snap.request.collectionId))
    throw new HttpError(409, `The folder that "${snap.request.name}" was in no longer exists; restore that folder first.`, 'parent_missing');
  const existed = exists(db, requests, id);
  if (existed) updateRequest(db, id, { ...definition(snap), collectionId: snap.request.collectionId });
  else
    createRequest(
      db,
      { ...definition(snap), collectionId: snap.request.collectionId },
      { id, openapiOperationId: (snap.request.openapiOperationId as string | null) ?? null, openapiFingerprint: (snap.request.openapiFingerprint as string | null) ?? null },
    );
  // An edit's snapshot doesn't hold examples or flow links; recreating a deleted request takes them from its deletion.
  const kept = snap.examples || snap.flowSteps ? snap : existed ? null : lastDeletion(db, id);
  const have = new Set(examplesOf(db, id).map((e) => e.id));
  copyExamples(db, (kept?.examples ?? []).filter((e) => !have.has(e.id)), id, true);
  const steps = kept?.flowSteps ?? [];
  for (const s of steps)
    db.update(flowSteps).set({ requestId: id }).where(and(eq(flowSteps.flowId, s.flowId), eq(flowSteps.id, s.stepId), isNull(flowSteps.requestId))).run();
  replaceVariables(db, 'request', id, snap.variables);
}

function lastDeletion(db: Db, requestId: string): RequestSnapshot | null {
  const row = db
    .select({ before: changeLog.before })
    .from(changeLog)
    .where(and(eq(changeLog.entityType, 'request'), eq(changeLog.entityId, requestId), eq(changeLog.action, 'delete')))
    .orderBy(desc(changeLog.updatedAt))
    .get();
  return (row?.before as RequestSnapshot | undefined) ?? null;
}

/** Recreates a deleted collection or folder and everything that was in it. */
function restoreSubtree(db: Db, snap: CollectionSnapshot) {
  const c = snap.collection;
  if (c.parentId && !exists(db, collections, c.parentId)) throw new HttpError(409, `The folder that "${c.name}" was in no longer exists; restore that folder first.`, 'parent_missing');
  if (!exists(db, collections, c.id))
    createCollection(db, { id: c.id, name: c.name, parentId: c.parentId, description: (c.description as string | null) ?? null, auth: c.auth as Auth, scripts: snap.scripts });
  replaceVariables(db, 'collection', c.id, snap.variables);
  if (snap.flows?.length) db.update(flows).set({ collectionId: c.id }).where(and(inArray(flows.id, snap.flows), isNull(flows.collectionId))).run();
  for (const r of snap.requests ?? []) restoreRequest(db, r);
  for (const f of snap.folders ?? []) restoreSubtree(db, f);
}

/** Undoes one change: an edit goes back to the version before it, a deletion comes back. */
export function restoreChange(db: Db, id: string): { message: string } {
  const change = getChange(db, id);
  if (!change) throw notFound('Change');
  if (change.action === 'create') throw new HttpError(400, 'A creation cannot be restored; delete the item instead.', 'not_restorable');
  const before = change.before;
  if (change.entityType === 'request') {
    const snap = before as RequestSnapshot;
    const current = requestSnapshot(db, snap.request.id);
    db.transaction(() => withSource('restore', () => restoreRequest(db, snap)));
    recordChange(db, { rootId: rootIdOf(db, snap.request.collectionId), entityType: 'request', entityId: snap.request.id, label: snap.request.name, action: current ? 'update' : 'create', before: current, after: requestSnapshot(db, snap.request.id) });
    return { message: current ? `Restored the earlier version of "${snap.request.name}".` : `Brought back "${snap.request.name}".` };
  }
  if (change.entityType === 'collection') {
    const snap = before as CollectionSnapshot;
    if (change.action === 'delete') {
      db.transaction(() => withSource('restore', () => restoreSubtree(db, snap)));
      recordChange(db, { rootId: rootIdOf(db, snap.collection.id), entityType: 'collection', entityId: snap.collection.id, label: snap.collection.name, action: 'create', before: null, after: collectionSnapshot(db, snap.collection.id) });
      return { message: `Brought back "${snap.collection.name}" and everything in it.` };
    }
    if (!exists(db, collections, snap.collection.id)) throw new HttpError(409, `"${snap.collection.name}" was deleted; restore it from its deletion first.`, 'gone');
    if (snap.collection.parentId && !exists(db, collections, snap.collection.parentId))
      throw new HttpError(409, `The folder that "${snap.collection.name}" was in no longer exists; restore that folder first.`, 'parent_missing');
    updateCollection(db, snap.collection.id, {
      name: snap.collection.name,
      description: (snap.collection.description as string | null) ?? null,
      auth: snap.collection.auth as Auth,
      scripts: snap.scripts,
      parentId: snap.collection.parentId,
    });
    return { message: `Restored the earlier settings of "${snap.collection.name}".` };
  }
  if (change.entityType === 'environment') {
    const env = db.select({ kind: environments.kind }).from(environments).where(eq(environments.id, change.entityId)).get();
    if (!env) throw new HttpError(409, `The environment "${change.label}" no longer exists.`, 'gone');
    replaceVariables(db, env.kind === 'global' ? 'global' : 'environment', change.entityId, before as CollectionSnapshot['variables']);
    return { message: `Restored the earlier variables of "${change.label}".` };
  }
  if (change.entityType === 'example') {
    const snap = before as ResponseExample;
    if (db.select({ id: responseExamples.id }).from(responseExamples).where(eq(responseExamples.id, snap.id)).get()) return { message: `The example “${snap.name}” is already there.` };
    if (!exists(db, requests, snap.requestId)) throw new HttpError(409, `The request the example “${snap.name}” belonged to was deleted; bring that request back first.`, 'parent_missing');
    withSource('restore', () => createExample(db, snap.requestId, snap, { id: snap.id, mask: false }));
    return { message: `Brought back the example “${snap.name}”.` };
  }
  if (change.entityType === 'flow') {
    const snap = before as FlowSnapshot;
    const current = flowSnapshot(db, snap.id);
    if (!current) throw new HttpError(409, `The flow "${snap.name}" no longer exists.`, 'gone');
    if (flowIsRunning(snap.id)) throw new HttpError(409, `"${snap.name}" is running; stop it first.`, 'busy');
    const collectionId = snap.collectionId && exists(db, collections, snap.collectionId) ? snap.collectionId : current.collectionId;
    const orphaned = snap.steps.filter((st) => st.requestId && !exists(db, requests, st.requestId));
    const steps = snap.steps.map((st) => (orphaned.includes(st) ? { ...st, requestId: null } : st));
    db.transaction(() =>
      withSource('restore', () => {
        updateFlow(db, snap.id, { name: snap.name, description: snap.description, collectionId, settings: snap.settings });
        saveGraph(db, snap.id, { steps, connections: snap.connections });
      }),
    );
    const after = flowSnapshot(db, snap.id)!;
    recordChange(db, { rootId: flowRoot(db, after), entityType: 'flow', entityId: snap.id, label: after.name, action: 'update', before: current, after });
    const missing = orphaned.length
      ? ` ${orphaned.map((st) => `"${st.name}"`).join(', ')} used ${orphaned.length === 1 ? 'a request that was' : 'requests that were'} deleted since, so ${orphaned.length === 1 ? 'it has' : 'they have'} no request now. To link ${orphaned.length === 1 ? 'it' : 'them'} again, bring the request back from Change history, then restore this change again.`
      : '';
    return { message: `Restored the earlier version of the flow "${snap.name}".${missing}` };
  }
  if (change.entityType === 'active-environment') {
    const was = before as { id: string; name: string } | null;
    if (was && !db.select({ id: environments.id }).from(environments).where(eq(environments.id, was.id)).get())
      throw new HttpError(409, `The environment "${was.name}" no longer exists.`, 'gone');
    activateEnvironment(db, was?.id ?? null);
    return { message: was ? `Switched back to "${was.name}".` : 'Switched back to no environment.' };
  }
  if (!exists(db, collections, change.entityId)) throw new HttpError(409, `"${change.label}" was deleted; restore it from its deletion first.`, 'gone');
  replaceVariables(db, 'collection', change.entityId, before as CollectionSnapshot['variables']);
  return { message: `Restored the earlier variables of "${change.label}".` };
}
