'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-test-'));
process.env.DATA_FILE = path.join(dir, 'db.json');
process.env.ADMIN_EMAIL = 'admin@test.it';
process.env.ADMIN_PASSWORD = 'adminpass123';
const { server } = require('../server');

let base;
test.before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function client() {
  let cookie = '';
  return async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
}

test('flusso completo admin + studente', async () => {
  const admin = client();
  const student = client();
  const other = client();

  assert.equal((await admin('POST', '/api/login', { email: 'admin@test.it', password: 'wrong' })).status, 401);
  assert.equal((await admin('POST', '/api/login', { email: 'admin@test.it', password: 'adminpass123' })).status, 200);

  // ingresso studenti con sola email: il nome viene ricavato dall'email
  const reg = await student('POST', '/api/enter', { email: 'mario.rossi@studenti.unimi.it' });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.user.role, 'student');
  assert.equal(reg.data.user.name, 'Mario Rossi');
  await other('POST', '/api/enter', { email: 'anna@studenti.unimi.it' });
  // rientro con la stessa email = stesso account
  const again = await client()('POST', '/api/enter', { email: 'Mario.Rossi@studenti.unimi.it' });
  assert.equal(again.status, 200);
  assert.equal(again.data.user.id, reg.data.user.id);
  // l'email dell'admin non entra senza password, e gli studenti non usano il login con password
  assert.equal((await client()('POST', '/api/enter', { email: 'admin@test.it' })).status, 403);
  assert.equal((await client()('POST', '/api/enter', { email: 'non-una-email' })).status, 400);

  // lo studente non può creare sondaggi
  assert.equal((await student('POST', '/api/surveys', { title: 'Hack?' })).status, 403);

  // admin crea un sondaggio sì/no
  const created = await admin('POST', '/api/surveys', { title: 'Ti piace la nuova feature del lunedì?' });
  assert.equal(created.status, 201);
  const survey = created.data.survey;
  assert.deepEqual(survey.options.map((o) => o.label), ['Sì', 'No']);

  // prima del voto lo studente non vede i conteggi
  let list = await student('GET', '/api/surveys');
  assert.equal(list.data.surveys[0].options[0].votes, undefined);

  // voto
  const voted = await student('POST', `/api/surveys/${survey.id}/vote`, { optionId: survey.options[0].id });
  assert.equal(voted.status, 200);
  assert.equal(voted.data.survey.totalVotes, 1);
  // cambio voto: resta 1 voto totale
  const changed = await student('POST', `/api/surveys/${survey.id}/vote`, { optionId: survey.options[1].id });
  assert.equal(changed.data.survey.totalVotes, 1);
  assert.equal(changed.data.survey.options[1].votes, 1);

  // chiusura: niente più voti
  await admin('PATCH', `/api/surveys/${survey.id}`, { status: 'closed' });
  assert.equal((await other('POST', `/api/surveys/${survey.id}/vote`, { optionId: survey.options[0].id })).status, 409);

  // feedback
  assert.equal((await student('POST', '/api/feedback', { title: 'x', description: 'troppo corto' })).status, 400);
  const fb = await student('POST', '/api/feedback', { category: 'piattaforma', title: 'Il calendario è lento', description: 'Ci mette 10 secondi a caricare.' });
  assert.equal(fb.status, 201);
  await other('POST', '/api/feedback', { title: 'Aule fredde', description: 'Il riscaldamento non funziona.', anonymous: true });

  // ogni studente vede solo i propri
  assert.equal((await other('GET', '/api/feedback')).data.feedback.length, 1);
  assert.equal((await student('GET', '/api/feedback')).data.feedback.length, 1);

  // admin vede tutti, l'anonimo senza autore
  const all = (await admin('GET', '/api/feedback')).data.feedback;
  assert.equal(all.length, 2);
  assert.equal(all.find((f) => f.anonymous).author, null);
  assert.equal(all.find((f) => !f.anonymous).author.name, 'Mario Rossi');

  // admin risponde; studente vede la risposta; studente non può modificare
  const upd = await admin('PATCH', `/api/feedback/${fb.data.feedback.id}`, { status: 'risolto', adminReply: 'Sistemato, grazie!' });
  assert.equal(upd.data.feedback.status, 'risolto');
  assert.equal((await student('PATCH', `/api/feedback/${fb.data.feedback.id}`, { status: 'nuovo' })).status, 403);
  assert.equal((await student('GET', '/api/feedback')).data.feedback[0].adminReply, 'Sistemato, grazie!');

  // richieste senza Content-Type JSON rifiutate (CSRF)
  const raw = await fetch(`${base}/api/login`, { method: 'POST', body: 'email=a', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(raw.status, 415);

  // path traversal sui file statici
  const trav = await fetch(`${base}/..%2fserver.js`);
  assert.equal(trav.status, 404);
});

test('regressioni dalle revisioni', async () => {
  const s = client();
  assert.equal((await s('POST', '/api/enter', { email: 'spazio@test.it' })).status, 201);

  // byte nullo nel path: risposta, niente crash
  assert.equal((await fetch(`${base}/%00`)).status, 400);
  assert.equal((await fetch(`${base}/`)).status, 200);

  // cookie estraneo malformato non rompe l'autenticazione
  const login = await fetch(`${base}/api/enter`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'spazio@test.it' }) });
  const sid = login.headers.get('set-cookie').split(';')[0];
  const me = await fetch(`${base}/api/me`, { headers: { Cookie: `other=100%; ${sid}` } });
  assert.equal(me.status, 200);

  // anonymous non booleano rifiutato
  assert.equal((await s('POST', '/api/feedback', { title: 'Test', description: 'descrizione lunga', anonymous: 'true' })).status, 400);

  // feedback anonimo: nessun userId su disco, ma lo studente lo vede ancora
  const anon = await s('POST', '/api/feedback', { title: 'Anonimo', description: 'descrizione lunga', anonymous: true });
  const onDisk = JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8')).feedback.find((f) => f.id === anon.data.feedback.id);
  assert.equal(onDisk.userId, undefined);
  assert.ok(onDisk.ownerTag);
  assert.ok((await s('GET', '/api/feedback')).data.feedback.some((f) => f.id === anon.data.feedback.id));

  // PATCH rifiutato non applica modifiche parziali
  const admin = client();
  await admin('POST', '/api/login', { email: 'admin@test.it', password: 'adminpass123' });
  const bad = await admin('PATCH', `/api/feedback/${anon.data.feedback.id}`, { status: 'risolto', adminReply: 5 });
  assert.equal(bad.status, 400);
  const after = (await admin('GET', '/api/feedback')).data.feedback.find((f) => f.id === anon.data.feedback.id);
  assert.equal(after.status, 'nuovo');
  assert.equal(after.author, null);

  // body troppo grande: arriva un 413 vero
  const big = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ x: 'a'.repeat(40000) }) });
  assert.equal(big.status, 413);

  // logout solo con JSON
  const formLogout = await fetch(`${base}/api/logout`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=1' });
  assert.equal(formLogout.status, 415);

  // i login staff riusciti non consumano il limite
  for (let i = 0; i < 25; i++) {
    assert.equal((await client()('POST', '/api/login', { email: 'admin@test.it', password: 'adminpass123' })).status, 200);
  }
  // uno studente non può usare il login con password
  assert.equal((await client()('POST', '/api/login', { email: 'spazio@test.it', password: 'qualsiasi' })).status, 401);
  // i fallimenti consumano il limite, per account
  const atk = client();
  let last;
  for (let i = 0; i < 11; i++) last = await atk('POST', '/api/login', { email: 'admin@test.it', password: 'sbagliata' });
  assert.equal(last.status, 429);
});
