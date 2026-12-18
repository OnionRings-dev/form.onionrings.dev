'use strict';
// Con OnionRings configurato: /admin porta al login OnionRings e la password staff non vale più.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-oidc-'));
process.env.DATA_FILE = path.join(dir, 'db.json');
process.env.PUBLIC_URL = 'https://form.example.org';
process.env.ONIONRINGS_CLIENT_ID = 'client-di-prova';
process.env.ONIONRINGS_CLIENT_SECRET = 'secret-di-prova';
process.env.STAFF_EMAILS = 'staff@example.org';
// Un vecchio admin con password e una sua chiave MCP: con OnionRings attivo non devono valere.
const crypto = require('crypto');
const oldSecret = 'orf_vecchia-chiave-di-prova';
fs.writeFileSync(process.env.DATA_FILE, JSON.stringify({
  users: [{ id: 'u1', role: 'admin', email: 'staff@example.org', name: 'Vecchio admin', password: 'x:y', createdAt: new Date().toISOString() }],
  apiTokens: [{ id: 't1', name: 'vecchia', prefix: 'orf_vecchi', hash: crypto.createHash('sha256').update(oldSecret).digest('hex'), userId: 'u1', createdAt: new Date().toISOString() }],
}));
const { server } = require('../server');

let base;
test.before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('staff solo tramite OnionRings', async () => {
  const admin = await fetch(`${base}/admin`, { redirect: 'manual' });
  assert.equal(admin.status, 302);
  assert.equal(admin.headers.get('location'), '/auth/login');
  const meta = await (await fetch(`${base}/api/meta`)).json();
  assert.equal(meta.staffLogin, 'onionrings');
  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@unimi.it', password: 'x' }),
  });
  assert.equal(login.status, 410);
  // nessun nuovo admin con password creato all'avvio
  const db = JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8'));
  assert.equal(db.users.filter((u) => u.role === 'admin').length, 1);
  // la chiave MCP di un admin non entrato con OnionRings è rifiutata
  const mcp = await fetch(`${base}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oldSecret}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(mcp.status, 401);
  // il modulo resta pubblico
  assert.equal((await fetch(`${base}/s/immatricolazione`)).status, 200);
});
