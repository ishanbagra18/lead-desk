import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { startTestServer, addUser } from './helpers.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('manager only sees leads from their own team in list', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'accounts' });

    await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Sales Lead', email: 's@mail.example', message: 'Quote', team: 'sales' },
    });
    await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Invoice', team: 'accounts' },
    });

    const salesRes = await t.request('/api/leads', { userId: 1 });
    assert.equal(salesRes.status, 200);
    assert.deepEqual(salesRes.body.map((l) => l.name), ['Sales Lead']);

    const accountsRes = await t.request('/api/leads', { userId: 2 });
    assert.equal(accountsRes.status, 200);
    assert.deepEqual(accountsRes.body.map((l) => l.name), ['Accounts Lead']);
  } finally {
    await t.close();
  }
});

test('manager cannot view or note a lead from another team by id', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'manager', team: 'sales' });
    const created = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Invoice', team: 'accounts' },
    });
    const leadId = created.body.id;

    const getRes = await t.request(`/api/leads/${leadId}`, { userId: 1 });
    assert.equal(getRes.status, 404);

    const noteRes = await t.request(`/api/leads/${leadId}/notes`, {
      method: 'POST',
      userId: 1,
      body: { text: 'Should not be allowed' },
    });
    assert.equal(noteRes.status, 404);
  } finally {
    await t.close();
  }
});

test('existing notes are preserved after running all migrations', () => {
  const preDir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-'));
  const db = openDb(':memory:');
  try {
    copyFileSync('server/migrations/001_init.sql', join(preDir, '001_init.sql'));
    copyFileSync('server/migrations/002_notes.sql', join(preDir, '002_notes.sql'));
    migrate(db, preDir);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const { lastInsertRowid: leadId } = db
      .prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
      .run('Lead One', 'lead1@mail.example', 'Hello', 'sales');
    db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(
      leadId,
      1,
      'Original note body',
    );

    // Run through 003 (and any subsequent migrations)
    migrate(db);

    const row = db.prepare('SELECT body, content FROM notes WHERE lead_id = ?').get(leadId);
    assert.equal(row.content, 'Original note body');
    assert.equal(row.body, 'Original note body');
  } finally {
    db.close();
    rmSync(preDir, { recursive: true, force: true });
  }
});

test('concurrent duplicate submissions create one lead and send one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Double Tap',
      email: 'double@mail.example',
      message: 'Sent twice from mobile',
      submission_id: 'sub-12345',
    };
    const [r1, r2] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    assert.equal(r1.body.id, r2.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

test('digestWindow covers full IST day even when server TZ is UTC', () => {
  // 2026-12-23 09:00 IST = 2026-12-23 03:30 UTC
  // Yesterday in IST is 2026-12-22: 2026-12-21T18:30:00.000Z .. 2026-12-22T18:29:59.999Z
  const script = `
    import { digestWindow } from './server/lib/digest.js';
    const w = digestWindow(new Date('2026-12-23T03:30:00.000Z'));
    console.log(JSON.stringify({ ymd: w.ymd, start: w.start.toISOString(), end: w.end.toISOString() }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
  const w = JSON.parse(out.trim());
  assert.equal(w.ymd, '2026-12-22');
  assert.equal(w.start, '2026-12-21T18:30:00.000Z');
  assert.equal(w.end, '2026-12-22T18:29:59.999Z');
});

test('leadsToday reflects database count across separate server instances', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-stats-'));
  const dbPath = join(dir, 'shared.db');
  const db = openDb(dbPath);
  migrate(db);
  const fixedNow = new Date('2026-12-23T06:00:00.000Z'); // 11:30 AM IST

  // Simulate a lead created earlier today (by another server instance before shutdown/scaling)
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'Early Lead',
    'early@mail.example',
    'Hi',
    'sales',
    '2026-12-23T01:00:00.000Z', // 06:30 AM IST
  );

  // Start a fresh server instance against the same DB
  const app = createApp({ db, clock: () => fixedNow });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/stats`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.leadsToday, 1);
  } finally {
    await new Promise((r) => server.close(r));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/leads avoids N+1 queries and returns owner_name and notes_count', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'member', team: 'sales' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
    );
    const insertNote = t.db.prepare(
      'INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)',
    );
    for (let i = 0; i < 20; i++) {
      const { lastInsertRowid } = insertLead.run(`Lead ${i}`, `l${i}@mail.example`, 'Hi', 'sales', i % 2 === 0 ? 2 : null);
      if (i % 2 === 0) insertNote.run(lastInsertRowid, 2, 'Note 1', 'Note 1');
    }

    let queries = 0;
    const origPrepare = t.db.prepare.bind(t.db);
    t.db.prepare = (sql) => {
      queries += 1;
      return origPrepare(sql);
    };

    const res = await t.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 20);

    const ownedLead = res.body.find((l) => l.owner_id === 2);
    assert.equal(ownedLead.owner_name, 'User 2');
    assert.equal(ownedLead.notes_count, 1);

    const unownedLead = res.body.find((l) => l.owner_id === null);
    assert.equal(unownedLead.owner_name, null);
    assert.equal(unownedLead.notes_count, 0);

    // 1 query for requireUser + 1 query for the leads list
    assert.ok(queries <= 2, `Expected at most 2 queries, got ${queries}`);
  } finally {
    await t.close();
  }
});
