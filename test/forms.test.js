'use strict';
// Moduli SurveyJS: modello predefinito, risposte validate dal server, risultati, CSV, pagina con anteprima social.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const forms = require('../lib/forms');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-forms-'));
process.env.DATA_FILE = path.join(dir, 'db.json');
process.env.ADMIN_EMAIL = 'admin@test.it';
process.env.ADMIN_PASSWORD = 'adminpass123';
process.env.ALLOWED_EMAIL_DOMAINS = 'studenti.unimi.it';
process.env.PUBLIC_URL = 'https://form.example.org';
delete process.env.ONIONRINGS_CLIENT_ID;
const { server } = require('../server');

let base;
test.before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function client() {
  let cookie = '';
  return async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method,
      redirect: 'manual',
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set && set.startsWith('sid=')) cookie = set.split(';')[0];
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer()); // tiene il BOM del CSV
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text, headers: res.headers };
  };
}

const good = {
  anno_immatricolazione: '2025/26',
  anno_corso: '1',
  esperienza_immatricolazione: 2,
  mail_temporanea_semplice: 'poco',
  preferenza_email_personale: 'personale',
  commento: '=HYPERLINK("http://x")',
};

test('modello immatricolazione: validazione del modello e delle risposte', () => {
  const model = require('../forms/immatricolazione.json');
  assert.equal(forms.validateModel(model).length, 6);
  const clean = forms.validateResponse(model, { ...good, extra: 'x', anno_corso: 1 });
  assert.equal(clean.extra, undefined);
  assert.equal(clean.anno_corso, '1');
  assert.throws(() => forms.validateResponse(model, { ...good, anno_corso: '9' }), /non valida/);
  assert.throws(() => forms.validateResponse(model, { ...good, esperienza_immatricolazione: 7 }), /non valida/);
  assert.throws(() => forms.validateResponse(model, { ...good, mail_temporanea_semplice: undefined }), /Rispondi/);
  assert.throws(() => forms.validateResponse(model, { ...good, commento: 'x'.repeat(1001) }), /troppo lunga/);
  assert.throws(() => forms.validateModel({ title: 'x', elements: [{ type: 'file', name: 'f' }] }), /non supportato/);
  assert.throws(() => forms.validateModel({ title: 'x', elements: [{ type: 'text', name: 'a' }, { type: 'text', name: 'a' }] }), /due volte/);
  assert.throws(() => forms.validateModel({ title: 'x', elements: [{ type: 'radiogroup', name: 'a', choicesByUrl: {}, choices: ['a', 'b'] }] }), /scritte nel modello/);
  assert.equal(forms.slugify('Mensa: è buona?'), 'mensa-e-buona');
});

test('flusso modulo: link pubblico, email universitaria, risposte, risultati e CSV', async () => {
  const anon = client();
  const pub = await anon('GET', '/api/forms/immatricolazione/public');
  assert.equal(pub.status, 200);
  assert.equal(pub.data.form.title, 'Immatricolazione in UNIMI');
  assert.deepEqual(pub.data.emailDomains, ['studenti.unimi.it']);
  assert.equal(pub.data.user, null);

  // senza accesso non si risponde; con email non universitaria non si entra
  assert.equal((await anon('PUT', '/api/forms/immatricolazione/response', { data: good })).status, 401);
  assert.equal((await client()('POST', '/api/enter', { email: 'mario@gmail.com' })).status, 400);

  const student = client();
  assert.equal((await student('POST', '/api/enter', { email: 'mario.rossi@studenti.unimi.it' })).status, 201);
  assert.equal((await student('PUT', '/api/forms/immatricolazione/response', { data: { ...good, anno_corso: 'x' } })).status, 400);
  const first = await student('PUT', '/api/forms/immatricolazione/response', { data: good });
  assert.equal(first.status, 201);
  const again = await student('PUT', '/api/forms/immatricolazione/response', { data: { ...good, esperienza_immatricolazione: 4 } });
  assert.equal(again.status, 200);
  const mine = await student('GET', '/api/forms/immatricolazione/public');
  assert.equal(mine.data.myResponse.data.esperienza_immatricolazione, 4);

  const other = client();
  await other('POST', '/api/enter', { email: 'anna.verdi@studenti.unimi.it' });
  assert.equal((await other('PUT', '/api/forms/immatricolazione/response', { data: { ...good, commento: '' } })).status, 201);

  // lo studente vede i moduli aperti ma non i conteggi, e non può vedere i risultati
  const list = await student('GET', '/api/forms');
  assert.equal(list.data.forms[0].answered, true);
  assert.equal(list.data.forms[0].responses, undefined);
  const formId = list.data.forms[0].id;
  assert.equal((await student('GET', `/api/forms/${formId}/results`)).status, 403);
  assert.equal((await student('GET', `/api/forms/${formId}/export`)).status, 403);

  const admin = client();
  assert.equal((await admin('POST', '/api/login', { email: 'admin@test.it', password: 'adminpass123' })).status, 200);
  const res = await admin('GET', `/api/forms/${formId}/results`);
  assert.equal(res.status, 200);
  assert.equal(res.data.form.responses, 2);
  const rating = res.data.results.find((q) => q.name === 'esperienza_immatricolazione');
  assert.equal(rating.average, 3);
  assert.equal(rating.options.find((o) => o.label.startsWith('4')).count, 1);
  const pref = res.data.results.find((q) => q.name === 'preferenza_email_personale');
  assert.equal(pref.options.find((o) => o.label.startsWith('Sì')).count, 2);
  assert.equal(res.data.results.find((q) => q.name === 'commento').texts.length, 1);

  const csv = await admin('GET', `/api/forms/${formId}/export`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.ok(csv.text.startsWith('﻿Data;Email;Nome;'));
  assert.match(csv.text, /mario\.rossi@studenti\.unimi\.it/);
  assert.match(csv.text, /;"'=HYPERLINK\(""http:\/\/x""\)"/); // formula neutralizzata

  // modulo chiuso: niente nuove risposte
  assert.equal((await admin('PATCH', `/api/forms/${formId}`, { status: 'closed' })).status, 200);
  assert.equal((await other('PUT', '/api/forms/immatricolazione/response', { data: good })).status, 409);
  assert.equal((await admin('PATCH', `/api/forms/${formId}`, { status: 'boh' })).status, 400);

  // nuovo modulo da JSON; indirizzo duplicato rifiutato
  const model = { title: 'Mensa 2027', elements: [{ type: 'boolean', name: 'buona', title: 'È buona?', isRequired: true }] };
  const created = await admin('POST', '/api/forms', { model });
  assert.equal(created.status, 201);
  assert.equal(created.data.form.slug, 'mensa-2027');
  assert.equal((await admin('POST', '/api/forms', { model })).status, 409);
  assert.equal((await admin('POST', '/api/forms', { model: { title: 'x' } })).status, 400);
  assert.equal((await student('PUT', '/api/forms/mensa-2027/response', { data: { buona: 'forse' } })).status, 400);
  assert.equal((await student('PUT', '/api/forms/mensa-2027/response', { data: { buona: true } })).status, 201);
  assert.equal((await admin('DELETE', `/api/forms/${created.data.form.id}`)).status, 200);
  assert.equal((await student('GET', '/api/forms/mensa-2027/public')).status, 404);
});

test('pagina del modulo con anteprima per WhatsApp/Telegram, favicon e cache', async () => {
  const c = client();
  const page = await c('GET', '/s/immatricolazione');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self';/);
  assert.match(page.text, /<title>Immatricolazione in UNIMI · OnionRings x UNIMI<\/title>/);
  assert.match(page.text, /property="og:image" content="https:\/\/form\.example\.org\/og\/immatricolazione\.png"/);
  assert.match(page.text, /property="og:url" content="https:\/\/form\.example\.org\/s\/immatricolazione"/);
  assert.match(page.text, /name="twitter:card" content="summary_large_image"/);
  assert.doesNotMatch(page.text, /%[A-Z_]+%/);
  assert.equal((await c('GET', '/s/non-esiste')).status, 404);
  const home = await c('GET', '/');
  assert.match(home.text, /og\/default\.png/);

  for (const asset of ['/favicon.ico', '/apple-touch-icon.png', '/icon-192.png', '/site.webmanifest', '/og/default.png', '/robots.txt']) {
    assert.equal((await c('GET', asset)).status, 200, asset);
  }
  const gz = await c('GET', '/vendor/surveyjs-3.4.0/survey-js-ui.min.js', undefined, { 'Accept-Encoding': 'gzip' });
  assert.equal(gz.status, 200);
  assert.match(gz.headers.get('cache-control'), /immutable/);
  const etag = gz.headers.get('etag');
  assert.equal((await c('GET', '/app.css', undefined, { 'If-None-Match': (await c('GET', '/app.css')).headers.get('etag') })).status, 304);
  assert.ok(etag);
  assert.equal((await c('GET', '/form.html')).status, 404); // le pagine si servono solo dai loro percorsi
});

test('accesso staff OnionRings non configurato: resta il login con password', async () => {
  const c = client();
  assert.equal((await c('GET', '/api/meta')).data.staffLogin, 'password');
  assert.equal((await c('POST', '/api/auth/onionrings', {})).status, 503);
  const cb = await c('GET', '/auth/callback?code=x&state=y');
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), '/?staff=scaduto');
  const out = await c('GET', '/auth/logged-out?state=z');
  assert.equal(out.status, 302);
  assert.equal(out.headers.get('location'), '/');
});

test('login diretto non configurato: torna alla home con un messaggio', async () => {
  const res = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/?staff=non_disponibile');
  assert.equal((await fetch(`${base}/admin`, { redirect: 'manual' })).status, 200);
});

test('MCP per agenti: solo con chiave dello staff', async () => {
  const admin = client();
  assert.equal((await admin('POST', '/api/login', { email: 'admin@test.it', password: 'adminpass123' })).status, 200);
  const student = client();
  await student('POST', '/api/enter', { email: 'luca.neri@studenti.unimi.it' });
  assert.equal((await student('POST', '/api/tokens', { name: 'furbo' })).status, 403);

  const created = await admin('POST', '/api/tokens', { name: 'Claude di prova' });
  assert.equal(created.status, 201);
  const { secret } = created.data;
  assert.match(secret, /^orf_/);
  assert.equal(created.data.mcpUrl, 'https://form.example.org/mcp');
  assert.ok(!JSON.stringify((await admin('GET', '/api/tokens')).data).includes(secret)); // mai più mostrata

  const rpc = async (body, { token = secret, origin } = {}) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(origin ? { Origin: origin } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: res.status === 202 ? null : await res.json() };
  };
  const call = (name, args, id = 9) => rpc({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: null })).status, 401);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'orf_sbagliata' })).status, 401);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${secret}` } })).status, 405);

  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.data.result.protocolVersion, '2025-06-18');
  assert.ok(init.data.result.capabilities.tools);
  assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = list.data.result.tools.map((t) => t.name);
  for (const n of ['list_forms', 'create_form', 'get_form_results', 'create_poll']) assert.ok(names.includes(n), n);

  const model = { title: 'Biblioteca serale', elements: [{ type: 'rating', name: 'utile', title: 'Ti sarebbe utile?', isRequired: true }] };
  const made = await call('create_form', { model, slug: 'biblioteca-serale' });
  assert.equal(made.data.result.isError, undefined);
  assert.equal(made.data.result.structuredContent.form.link, 'https://form.example.org/s/biblioteca-serale');
  const dup = await call('create_form', { model, slug: 'biblioteca-serale' });
  assert.equal(dup.data.result.isError, true);
  const bad = await call('create_form', { model: { title: 'x', elements: [{ type: 'file', name: 'f' }] } });
  assert.equal(bad.data.result.isError, true);
  assert.match(bad.data.result.content[0].text, /non supportato/);

  assert.equal((await student('PUT', '/api/forms/biblioteca-serale/response', { data: { utile: 5 } })).status, 201);
  const results = await call('get_form_results', { slug: 'biblioteca-serale' });
  assert.equal(results.data.result.structuredContent.results[0].average, 5);
  assert.ok(!JSON.stringify(results.data).includes('luca.neri')); // niente email degli studenti

  const poll = await call('create_poll', { question: 'Aula studio aperta di sabato?' });
  assert.deepEqual(poll.data.result.structuredContent.poll.options.map((o) => o.label), ['Sì', 'No']);
  assert.equal((await call('set_form_status', { slug: 'biblioteca-serale', status: 'closed' })).data.result.structuredContent.form.status, 'closed');
  assert.equal((await call('nope', {})).data.error.code, -32602);

  // revoca: la chiave smette subito di funzionare
  const tokens = (await admin('GET', '/api/tokens')).data.tokens;
  assert.ok(tokens[0].lastUsedAt);
  assert.equal((await admin('DELETE', `/api/tokens/${tokens[0].id}`)).status, 200);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
});
