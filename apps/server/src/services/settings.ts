import { eq } from 'drizzle-orm';
import { McpSettings, Preferences, RequestDefaults, type RequestSettings, type UpdateMcpSettings, type UpdatePreferences, type UpdateRequestDefaults } from '@postguy/shared';
import type { z } from 'zod';
import type { Db } from '../db/client.ts';
import { appSettings } from '../db/schema.ts';

export function getMcpSettings(db: Db): McpSettings {
  const row = db.select().from(appSettings).where(eq(appSettings.key, 'mcp')).get();
  return McpSettings.parse(row?.value ?? {});
}

export function updateMcpSettings(db: Db, patch: z.output<typeof UpdateMcpSettings>): McpSettings {
  const next = McpSettings.parse({ ...getMcpSettings(db), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) });
  db.insert(appSettings)
    .values({ key: 'mcp', value: next, updatedAt: Date.now() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: next, updatedAt: Date.now() } })
    .run();
  return next;
}

const UNTRUSTED = 'mcpUntrustedHosts';
const RETIRED = 'retiredSecrets';
const KEEP_RETIRED = 500;
const MIN_RETIRED = 4;

/** Values secrets held before they were changed or removed; old responses may still contain them. */
export function retiredSecrets(db: Db): string[] {
  const row = db.select().from(appSettings).where(eq(appSettings.key, RETIRED)).get();
  return Array.isArray(row?.value) ? (row.value as string[]) : [];
}

export function retireSecrets(db: Db, values: Iterable<string>) {
  const add = [...values].filter((v) => v.length >= MIN_RETIRED);
  if (!add.length) return;
  const kept = retiredSecrets(db).filter((v) => !add.includes(v));
  const value = [...kept, ...new Set(add)].slice(-KEEP_RETIRED);
  db.insert(appSettings)
    .values({ key: RETIRED, value, updatedAt: Date.now() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: Date.now() } })
    .run();
}

/** Hosts that appeared only through Claude's edits; secrets don't go there until the user sends there. */
export function untrustedHosts(db: Db): Set<string> {
  const row = db.select().from(appSettings).where(eq(appSettings.key, UNTRUSTED)).get();
  return new Set(Array.isArray(row?.value) ? (row.value as string[]) : []);
}

function saveUntrusted(db: Db, hosts: Set<string>) {
  const value = [...hosts].sort();
  db.insert(appSettings)
    .values({ key: UNTRUSTED, value, updatedAt: Date.now() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: Date.now() } })
    .run();
}

export function markUntrusted(db: Db, hosts: Iterable<string>) {
  const set = untrustedHosts(db);
  const before = set.size;
  for (const h of hosts) set.add(h);
  if (set.size !== before) saveUntrusted(db, set);
}

/** The user sent to this URL themselves, so its host is theirs again. */
export function trustHostOf(db: Db, url: string) {
  let host: string;
  try {
    host = new URL(url).host.toLowerCase();
  } catch {
    return;
  }
  const set = untrustedHosts(db);
  if (set.delete(host)) saveUntrusted(db, set);
}

export function getRequestDefaults(db: Db): RequestDefaults {
  const row = db.select().from(appSettings).where(eq(appSettings.key, 'requests')).get();
  return RequestDefaults.parse(row?.value ?? {});
}

export function updateRequestDefaults(db: Db, patch: z.output<typeof UpdateRequestDefaults>): RequestDefaults {
  const next = RequestDefaults.parse({ ...getRequestDefaults(db), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) });
  db.insert(appSettings)
    .values({ key: 'requests', value: next, updatedAt: Date.now() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: next, updatedAt: Date.now() } })
    .run();
  return next;
}

/** A request's own settings over the defaults; unset values follow the defaults. */
export function effectiveSettings(db: Db, own: RequestSettings): RequestSettings {
  const d = getRequestDefaults(db);
  return {
    ...own,
    timeoutMs: own.timeoutMs ?? d.timeoutMs,
    followRedirects: own.followRedirects ?? d.followRedirects,
    rejectUnauthorized: own.rejectUnauthorized ?? d.rejectUnauthorized,
  };
}

export function getPreferences(db: Db): Preferences {
  const row = db.select().from(appSettings).where(eq(appSettings.key, 'preferences')).get();
  return Preferences.parse(row?.value ?? {});
}

export function updatePreferences(db: Db, patch: z.output<typeof UpdatePreferences>): Preferences {
  const next = Preferences.parse({ ...getPreferences(db), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) });
  db.insert(appSettings)
    .values({ key: 'preferences', value: next, updatedAt: Date.now() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: next, updatedAt: Date.now() } })
    .run();
  return next;
}
