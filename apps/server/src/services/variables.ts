import { and, asc, eq, inArray } from 'drizzle-orm';
import { MASK } from '@postguy/core';
import { newId, VariableInput, type Variable, type VariableScope } from '@postguy/shared';
import type { z } from 'zod';
import type { Db } from '../db/client.ts';
import { collections, environments, variables } from '../db/schema.ts';
import { ENVIRONMENTS_ROOT, recordChange, rootIdOf, variablesSnapshot } from './changelog.ts';
import { badRequest } from '../lib/errors.ts';
import { retireSecrets } from './settings.ts';

export function listVariables(db: Db, scope: VariableScope, ownerId: string, reveal = false): Variable[] {
  const rows = db
    .select()
    .from(variables)
    .where(and(eq(variables.scope, scope), eq(variables.ownerId, ownerId)))
    .orderBy(asc(variables.sortOrder))
    .all();
  return rows.map(({ sortOrder: _s, ...v }) => (v.isSecret && !reveal && v.value ? { ...v, value: MASK } : v));
}

/** Replaces all variables of an owner. A masked secret value keeps the stored value. */
export function replaceVariables(
  db: Db,
  scope: VariableScope,
  ownerId: string,
  input: z.output<typeof VariableInput>[],
): Variable[] {
  const keys = new Set<string>();
  for (const v of input) {
    if (keys.has(v.key)) throw badRequest(`Duplicate variable "${v.key}"`);
    keys.add(v.key);
  }
  const existing = new Map(listVariables(db, scope, ownerId, true).map((v) => [v.key, v]));
  const tracked = scope === 'collection' || scope === 'environment' || scope === 'global';
  const before = tracked ? variablesSnapshot(db, ownerId, scope) : null;
  const now = Date.now();
  const kept = new Map(input.map((v) => [v.key, v.value === MASK ? existing.get(v.key)?.value : v.value]));
  retireSecrets(db, [...existing.values()].filter((v) => v.isSecret && v.value && kept.get(v.key) !== v.value).map((v) => v.value));
  db.transaction((tx) => {
    tx.delete(variables).where(and(eq(variables.scope, scope), eq(variables.ownerId, ownerId))).run();
    input.forEach((v, i) => {
      const prev = existing.get(v.key);
      const value = v.value === MASK && prev ? prev.value : v.value;
      tx.insert(variables)
        .values({
          id: prev?.id ?? newId(),
          scope,
          ownerId,
          key: v.key,
          value,
          isSecret: v.isSecret,
          enabled: v.enabled,
          sortOrder: i,
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
        })
        .run();
    });
  });
  if (before && scope === 'collection') {
    const label = db.select({ name: collections.name }).from(collections).where(eq(collections.id, ownerId)).get()?.name;
    if (label !== undefined)
      recordChange(db, { rootId: rootIdOf(db, ownerId), entityType: 'variables', entityId: ownerId, label, action: 'update', before, after: variablesSnapshot(db, ownerId) });
  } else if (before) {
    const env = db.select({ name: environments.name, kind: environments.kind }).from(environments).where(eq(environments.id, ownerId)).get();
    if (env)
      recordChange(db, { rootId: ENVIRONMENTS_ROOT, entityType: 'environment', entityId: ownerId, label: env.kind === 'global' ? 'Globals' : env.name, action: 'update', before, after: variablesSnapshot(db, ownerId, scope as 'environment' | 'global') });
  }
  return listVariables(db, scope, ownerId);
}

/** Enabled variables of an owner as a resolver map. */
export function variableMap(db: Db, scope: VariableScope, ownerId: string) {
  const out: Record<string, { value: string; secret: boolean; ownerId: string }> = {};
  for (const v of listVariables(db, scope, ownerId, true)) {
    if (v.enabled) out[v.key] = { value: v.value, secret: v.isSecret, ownerId };
  }
  return out;
}

/** Sets one variable, keeping its secret flag and position when it exists, and enables it; others are untouched. */
export function setVariable(db: Db, scope: VariableScope, ownerId: string, key: string, value: string, isSecret?: boolean): Variable {
  const current = listVariables(db, scope, ownerId, true);
  const prev = current.find((v) => v.key === key);
  const next = prev
    ? current.map((v) => (v.key === key ? { ...v, value, isSecret: isSecret ?? v.isSecret, enabled: true } : v))
    : [...current, { key, value, isSecret: isSecret ?? false, enabled: true }];
  replaceVariables(db, scope, ownerId, next.map((v) => ({ key: v.key, value: v.value, isSecret: v.isSecret, enabled: v.enabled })));
  return listVariables(db, scope, ownerId, false).find((v) => v.key === key)!;
}

/** Keeps the secret values of owners about to lose their variables on the list hidden from Claude. */
export function retireSecretsOf(db: Db, scope: VariableScope, ownerIds: string[]) {
  if (!ownerIds.length) return;
  const rows = db.select({ value: variables.value }).from(variables).where(and(eq(variables.scope, scope), inArray(variables.ownerId, ownerIds), eq(variables.isSecret, true))).all();
  retireSecrets(db, rows.map((r) => r.value).filter(Boolean));
}
