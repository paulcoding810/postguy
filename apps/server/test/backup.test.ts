import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/app.ts';
import { openDatabase } from '../src/db/client.ts';

const TOKEN = 't';
let dir: string;
let close: () => void;
let app: Awaited<ReturnType<typeof buildServer>>;
const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}` }, ...(payload && { payload }) });
  return { status: res.statusCode, body: JSON.parse(res.body) };
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'postguy-backup-'));
  const opened = openDatabase(join(dir, 'postguy.db'));
  close = opened.close;
  app = await buildServer({ db: opened.db, token: TOKEN, dataDir: dir });
});
afterEach(async () => {
  await app.close();
  close();
  rmSync(dir, { recursive: true, force: true });
});

describe('Back up now', () => {
  it('writes a complete copy of the database next to it and lists it', async () => {
    await call('POST', '/collections', { name: 'Kept in the backup', parentId: null });
    const backup = (await call('POST', '/settings/backup')).body;
    expect(backup).toMatchObject({ kind: 'manual' });
    expect(backup.name).toMatch(/^postguy\.db\.bak-manual-\d{4}-/);
    expect(backup.size).toBeGreaterThan(0);

    await call('POST', '/collections', { name: 'Made after', parentId: null });
    const copy = new Database(backup.path, { readonly: true });
    const names = copy.prepare('SELECT name FROM collections').all().map((r: any) => r.name);
    copy.close();
    expect(names).toEqual(['Kept in the backup']);

    const listed = (await call('GET', '/settings/app')).body.backups;
    expect(listed.map((b: any) => [b.name, b.kind])).toEqual([[backup.name, 'manual']]);
  });
});
