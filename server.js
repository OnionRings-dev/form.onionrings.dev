'use strict';
// FeedBack OnionRings x UNIMI — server HTTP senza dipendenze esterne.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Store } = require('./lib/store');
const forms = require('./lib/forms');
const onionAuth = require('./lib/oidc');
const { createMcp, ToolError } = require('./lib/mcp');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY = 32 * 1024;
const MAX_FORM_BODY = 128 * 1024; // modelli SurveyJS caricati dallo staff
// Indirizzo pubblico del sito: serve per i link assoluti delle anteprime (WhatsApp, Telegram...).
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const SECURE_COOKIE = process.env.COOKIE_SECURE === '1';
// Dietro un reverse proxy fidato (Apache sullo stesso host) l'IP reale è l'ultimo valore di X-Forwarded-For.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1];
  }
  return req.socket.remoteAddress;
}

const FEEDBACK_CATEGORIES = ['didattica', 'servizi', 'piattaforma', 'strutture', 'altro'];
const FEEDBACK_STATUSES = ['nuovo', 'in_lavorazione', 'risolto', 'archiviato'];

const store = new Store(DATA_FILE);

// Chiave per i feedback anonimi: nel db si salva solo HMAC(chiave, userId), non l'id dello studente.
// Così chi legge db.json (backup, admin di sistema) non può risalire all'autore senza anche la chiave.
const ANON_KEY_FILE = process.env.ANON_KEY_FILE || path.join(path.dirname(DATA_FILE), 'anon.key');
const ANON_KEY = (() => {
  if (process.env.ANON_SECRET) return process.env.ANON_SECRET;
  try {
    return fs.readFileSync(ANON_KEY_FILE, 'utf8').trim();
  } catch {
    const key = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(ANON_KEY_FILE, key, { mode: 0o600 });
    return key;
  }
})();
const anonTag = (userId) => crypto.createHmac('sha256', ANON_KEY).update(userId).digest('hex');
const isOwner = (f, user) => (f.anonymous ? f.ownerTag === anonTag(user.id) : f.userId === user.id);
const db = store.data;
const sessions = new Map(); // token -> { userId, expires }

// ---------- utilità ----------
const id = () => crypto.randomUUID();
const now = () => new Date().toISOString();

// scrypt asincrono: non blocca l'event loop durante login/registrazione.
const scrypt = (password, salt) =>
  new Promise((resolve, reject) => crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key))));

async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${(await scrypt(password, salt)).toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const candidate = await scrypt(password, salt);
  const expected = Buffer.from(hash, 'hex');
  return expected.length === candidate.length && crypto.timingSafeEqual(candidate, expected);
}

// Hash fittizio: il login con email inesistente impiega lo stesso tempo di uno con email esistente.
let DUMMY_HASH = null;
const dummyHash = async () => (DUMMY_HASH ||= await hashPassword(crypto.randomBytes(16).toString('hex')));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function str(value, field, { min = 1, max = 200 } = {}) {
  if (typeof value !== 'string') throw new HttpError(400, `Il campo "${field}" è obbligatorio.`);
  const v = value.trim();
  if (v.length < min) throw new HttpError(400, `Il campo "${field}" è troppo corto (minimo ${min} caratteri).`);
  if (v.length > max) throw new HttpError(400, `Il campo "${field}" è troppo lungo (massimo ${max} caratteri).`);
  return v;
}

function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email, role: u.role };
}

function send(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readJson(req, maxBody = MAX_BODY, { allowArray = false } = {}) {
  return new Promise((resolve, reject) => {
    const type = req.headers['content-type'] || '';
    // Richiedere application/json impedisce i POST cross-site da form HTML (difesa CSRF insieme a SameSite).
    if (type.split(';')[0].trim().toLowerCase() !== 'application/json') return reject(new HttpError(415, 'Content-Type deve essere application/json.'));
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (c) => {
      if (tooLarge) return; // continua a drenare il body senza accumularlo, così il 413 arriva al client
      size += c.length;
      if (size > maxBody) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new HttpError(413, 'Richiesta troppo grande.'));
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!parsed || typeof parsed !== 'object' || (Array.isArray(parsed) && !allowArray)) throw new Error();
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'JSON non valido.'));
      }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    // Nessun decodeURIComponent: il nostro sid è esadecimale e un cookie estraneo malformato non deve causare errori.
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function sessionCookie(token, maxAgeSec) {
  return `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${SECURE_COOKIE ? '; Secure' : ''}`;
}

// Sessione locale del browser. Per lo staff entrato con OnionRings ogni richiesta verifica online
// il token legato alla sessione (introspezione): se OnionRings l'ha chiuso, la sessione locale decade.
async function currentUser(req) {
  const token = parseCookies(req).sid;
  if (!token) return null;
  const s = sessions.get(token);
  if (!s || s.expires < Date.now()) {
    sessions.delete(token);
    return null;
  }
  const user = db.users.find((u) => u.id === s.userId) || null;
  if (!user) return null;
  if (s.oidc) {
    let ok;
    try {
      ok = await onionAuth.validate(s.oidc);
    } catch (err) {
      console.error('[onionrings] introspezione non riuscita:', err.message);
      throw new HttpError(503, 'Non riesco a verificare il tuo accesso con OnionRings. Riprova tra poco.');
    }
    if (!ok || !onionAuth.isStaffEmail(user.email)) {
      sessions.delete(token);
      return null;
    }
  } else if (user.role === 'admin' && onionAuth.enabled) {
    // Con OnionRings attivo le vecchie sessioni staff con password non valgono più.
    sessions.delete(token);
    return null;
  }
  return user;
}

async function requireUser(req, role) {
  const user = await currentUser(req);
  if (!user) throw new HttpError(401, 'Accedi per continuare.');
  if (role && user.role !== role) throw new HttpError(403, 'Non hai i permessi per questa azione.');
  return user;
}

// Limiti di frequenza in memoria. Si contano solo gli eventi "costosi": login falliti (per IP+email
// e, con soglia alta, per IP, così una rete di ateneo dietro NAT non viene bloccata) e registrazioni per IP.
const WINDOW_MS = 15 * 60 * 1000;
const rateBuckets = new Map();
function bucket(key) {
  const t = Date.now();
  let e = rateBuckets.get(key);
  if (!e || e.reset < t) {
    e = { count: 0, reset: t + WINDOW_MS };
    rateBuckets.set(key, e);
  }
  return e;
}
const tooMany = () => new HttpError(429, 'Troppi tentativi. Riprova tra qualche minuto.');
function assertUnderLimit(key, limit) {
  if (bucket(key).count >= limit) throw tooMany();
}
const hit = (key) => { bucket(key).count += 1; };
const LIMITS = { failPerAccount: 10, failPerIp: 200, registerPerIp: 60, feedbackPerUser: 10, formSavesPerUser: 30 };

// Pulizia periodica di sessioni scadute e contatori.
setInterval(() => {
  const t = Date.now();
  for (const [k, s] of sessions) if (s.expires < t) sessions.delete(k);
  for (const [k, e] of rateBuckets) if (e.reset < t) rateBuckets.delete(k);
  for (const [k, tx] of oidcTx) if (tx.expiresAt < t) oidcTx.delete(k);
}, 10 * 60 * 1000).unref();

function surveyView(survey, user) {
  const votes = db.votes.filter((v) => v.surveyId === survey.id);
  const mine = votes.find((v) => v.userId === user.id);
  const showResults = user.role === 'admin' || Boolean(mine) || survey.status === 'closed';
  return {
    id: survey.id,
    title: survey.title,
    description: survey.description,
    status: survey.status,
    createdAt: survey.createdAt,
    options: survey.options.map((o) => ({
      id: o.id,
      label: o.label,
      ...(showResults ? { votes: votes.filter((v) => v.optionId === o.id).length } : {}),
    })),
    totalVotes: showResults ? votes.length : undefined,
    myVote: mine ? mine.optionId : null,
  };
}

function feedbackView(f, forAdmin) {
  const base = {
    id: f.id,
    category: f.category,
    title: f.title,
    description: f.description,
    status: f.status,
    adminReply: f.adminReply || '',
    anonymous: f.anonymous,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
  };
  if (forAdmin) {
    const author = f.anonymous ? null : db.users.find((u) => u.id === f.userId);
    base.author = author ? { name: author.name, email: author.email } : null;
  }
  return base;
}

// ---------- seed admin ----------
function seedAdmin() {
  // Con OnionRings lo staff entra dal provider: nessun account con password da creare.
  if (onionAuth.enabled || db.users.some((u) => u.role === 'admin')) return;
  const email = (process.env.ADMIN_EMAIL || 'admin@unimi.it').toLowerCase();
  let password = process.env.ADMIN_PASSWORD;
  if (!password) {
    password = crypto.randomBytes(9).toString('base64url');
    console.log(`\n[setup] Creato admin ${email} con password temporanea: ${password}\n`);
  }
  const salt = crypto.randomBytes(16).toString('hex'); // all'avvio va bene la versione sincrona
  const hash = `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
  db.users.push({ id: id(), name: 'Amministratore', email, role: 'admin', password: hash, createdAt: now() });
  store.save();
}
seedAdmin();

// ---------- moduli predefiniti (cartella forms/) ----------
// Ogni file forms/<slug>.json viene caricato una sola volta: se lo staff poi lo elimina non ricompare.
function seedForms() {
  const dir = path.join(__dirname, 'forms');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return; }
  if (!Array.isArray(db.seededForms)) db.seededForms = [];
  let changed = false;
  for (const file of files) {
    const slug = file.slice(0, -5);
    if (db.seededForms.includes(slug)) continue;
    const model = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    forms.validateModel(model);
    if (!db.forms.some((f) => f.slug === slug)) {
      db.forms.push({ id: id(), slug, title: forms.text(model.title), model, status: 'open', createdAt: now(), updatedAt: now() });
    }
    db.seededForms.push(slug);
    changed = true;
  }
  if (changed) store.save();
}
seedForms();

// ---------- rotte API ----------
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}$`);
  routes.push({ method, re, keys, handler });
};

const ALLOWED_DOMAINS = (process.env.ALLOWED_EMAIL_DOMAINS || '')
  .split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);

// Nome leggibile dall'email: "giulia.verdi@..." -> "Giulia Verdi".
function nameFromEmail(email) {
  const local = email.split('@')[0].replace(/[._-]+/g, ' ').replace(/\d+/g, ' ').trim();
  const name = local.split(/\s+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
  return (name || email.split('@')[0]).slice(0, 80);
}

// Ingresso studenti: solo email, nessuna password. Se l'email è nuova crea lo studente.
// Gli account admin non possono entrare da qui: usano /api/login con password.
route('POST', '/api/enter', async (req, res) => {
  const ip = clientIp(req);
  const body = await readJson(req);
  const email = str(body.email, 'email', { max: 120 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Inserisci un indirizzo email valido.');
  if (ALLOWED_DOMAINS.length && !ALLOWED_DOMAINS.includes(email.split('@')[1])) {
    throw new HttpError(400, `Usa la tua email istituzionale (${ALLOWED_DOMAINS.map((d) => '@' + d).join(', ')}).`);
  }
  let user = db.users.find((u) => u.email === email);
  if (user && user.role !== 'student') {
    throw new HttpError(403, "Questo indirizzo è dello staff: usa l'accesso staff con password.");
  }
  if (!user) {
    assertUnderLimit(`reg:${ip}`, LIMITS.registerPerIp);
    hit(`reg:${ip}`);
    user = { id: id(), name: nameFromEmail(email), email, role: 'student', createdAt: now() };
    store.mutate(() => db.users.push(user));
    return startSession(req, res, user, 201);
  }
  startSession(req, res, user, 200);
});

route('POST', '/api/login', async (req, res) => {
  if (onionAuth.enabled) throw new HttpError(410, 'Lo staff ora entra con OnionRings.');
  const ip = clientIp(req);
  const body = await readJson(req);
  const email = String(body.email || '').trim().toLowerCase();
  const pwd = typeof body.password === 'string' ? body.password : '';
  assertUnderLimit(`fail-ip:${ip}`, LIMITS.failPerIp);
  assertUnderLimit(`fail-acc:${ip}:${email}`, LIMITS.failPerAccount);
  // Il login con password è solo per lo staff; gli studenti entrano con /api/enter.
  const user = db.users.find((u) => u.email === email && u.role === 'admin');
  const ok = await verifyPassword(pwd, user ? user.password : await dummyHash());
  if (!user || !ok) {
    hit(`fail-ip:${ip}`);
    hit(`fail-acc:${ip}:${email}`);
    throw new HttpError(401, 'Email o password non corrette.');
  }
  startSession(req, res, user, 200);
});

function createSession(req, user, extra = {}) {
  const previous = parseCookies(req).sid;
  if (previous) sessions.delete(previous); // niente sessioni orfane dopo un nuovo login
  const token = crypto.randomBytes(32).toString('hex');
  const expires = Math.min(Date.now() + SESSION_TTL_MS, extra.oidc ? extra.oidc.expiresAt : Infinity);
  sessions.set(token, { userId: user.id, expires, ...extra });
  return { token, maxAgeSec: Math.max(1, Math.floor((expires - Date.now()) / 1000)) };
}

function startSession(req, res, user, status) {
  const { token, maxAgeSec } = createSession(req, user);
  send(res, status, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(token, maxAgeSec) });
}

route('POST', '/api/logout', async (req, res) => {
  await readJson(req); // richiede application/json: niente logout forzato da form cross-site
  const token = parseCookies(req).sid;
  const s = token ? sessions.get(token) : null;
  if (token) sessions.delete(token);
  const cookies = [sessionCookie('', 0)];
  let redirect = '/';
  // Staff OnionRings: si chiude anche la sessione centrale di questo browser, poi si torna su /auth/logged-out.
  if (s && s.oidc && onionAuth.enabled && PUBLIC_URL) {
    try {
      const state = onionAuth.randomState();
      redirect = await onionAuth.logoutUrl(PUBLIC_URL, s.oidc, state);
      const txId = crypto.randomBytes(24).toString('hex');
      oidcTx.set(txId, { kind: 'logout', state, expiresAt: Date.now() + 10 * 60 * 1000 });
      cookies.push(txCookie(txId, 600));
    } catch (err) {
      console.error('[onionrings] logout centrale non disponibile:', err.message);
      redirect = '/?staff=logout_locale';
    }
  }
  send(res, 200, { ok: true, redirect }, { 'Set-Cookie': cookies });
});

// ---------- accesso staff con OnionRings ----------
// Transazioni OIDC brevi (login e logout) legate al browser da un cookie opaco SameSite=Lax,
// che deve arrivare anche sul ritorno da auth.onionrings.dev.
const oidcTx = new Map();
const TX_COOKIE = 'oidc_tx';
const txCookie = (value, maxAgeSec) =>
  `${TX_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=${maxAgeSec}${SECURE_COOKIE ? '; Secure' : ''}`;
function takeTx(req, kind) {
  const txId = parseCookies(req)[TX_COOKIE];
  const tx = txId ? oidcTx.get(txId) : null;
  if (txId) oidcTx.delete(txId); // usata una sola volta, anche se fallisce
  return tx && tx.kind === kind && tx.expiresAt > Date.now() ? tx : null;
}

// Avvio del login OnionRings: crea la transazione (PKCE, state, nonce) legata al browser.
async function beginOnionLogin(req) {
  if (!onionAuth.enabled || !PUBLIC_URL) throw new HttpError(503, "L'accesso con OnionRings non è ancora configurato.");
  const ip = clientIp(req);
  assertUnderLimit(`oidc:${ip}`, 60);
  hit(`oidc:${ip}`);
  if (oidcTx.size > 5000) throw tooMany();
  let started;
  try {
    started = await onionAuth.startLogin(PUBLIC_URL);
  } catch (err) {
    console.error('[onionrings] discovery non riuscita:', err.message);
    throw new HttpError(503, 'OnionRings non risponde. Riprova tra poco.');
  }
  const txId = crypto.randomBytes(24).toString('hex');
  oidcTx.set(txId, { kind: 'login', ...started.tx });
  return { url: started.url, cookie: txCookie(txId, 600) };
}

route('POST', '/api/auth/onionrings', async (req, res) => {
  await readJson(req);
  const { url, cookie } = await beginOnionLogin(req);
  send(res, 200, { url }, { 'Set-Cookie': cookie });
});

// Navigazione diretta: /auth/login porta alla pagina di accesso di auth.onionrings.dev.
// Lo state legato al cookie della transazione impedisce di completare login avviati da altri.
async function handleAuthLogin(req, res) {
  try {
    const { url, cookie } = await beginOnionLogin(req);
    redirect(res, url, [cookie]);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    redirect(res, err.status === 429 ? '/?staff=troppi' : '/?staff=non_disponibile');
  }
}

const redirect = (res, location, cookies = []) => {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });
  res.end();
};

async function handleAuthCallback(req, res, search) {
  const clear = txCookie('', 0);
  const tx = takeTx(req, 'login');
  if (!onionAuth.enabled || !PUBLIC_URL || !tx) return redirect(res, '/?staff=scaduto', [clear]);
  if (new URLSearchParams(search).get('error')) return redirect(res, '/?staff=annullato', [clear]);
  let who;
  try {
    who = await onionAuth.finishLogin(PUBLIC_URL, tx, search);
  } catch (err) {
    console.error('[onionrings] callback non valida:', err.message);
    return redirect(res, '/?staff=errore', [clear]);
  }
  if (!who.email || !who.emailVerified || !onionAuth.isStaffEmail(who.email)) {
    console.warn(`[onionrings] accesso staff negato a ${who.email || who.subject}`);
    return redirect(res, '/?staff=non_abilitato', [clear]);
  }
  // Collegamento per (issuer, sub), mai solo per email.
  let user = db.users.find((u) => u.oidcIssuer === who.issuer && u.oidcSubject === who.subject);
  store.mutate(() => {
    if (!user) {
      user = { id: id(), role: 'admin', oidcIssuer: who.issuer, oidcSubject: who.subject, createdAt: now() };
      db.users.push(user);
    }
    user.email = who.email;
    user.name = who.name || nameFromEmail(who.email);
    user.lastLoginAt = now();
  });
  const { token, maxAgeSec } = createSession(req, user, {
    oidc: { issuer: who.issuer, subject: who.subject, sid: who.sid, accessToken: who.accessToken, idToken: who.idToken, expiresAt: who.expiresAt },
  });
  redirect(res, '/admin', [clear, sessionCookie(token, maxAgeSec)]);
}

function handleLoggedOut(req, res, search) {
  const tx = takeTx(req, 'logout');
  const state = new URLSearchParams(search).get('state');
  const ok = tx && state && state === tx.state;
  redirect(res, ok ? '/?staff=uscito' : '/', [txCookie('', 0), sessionCookie('', 0)]);
}

route('GET', '/api/me', async (req, res) => {
  send(res, 200, { user: publicUser(await requireUser(req)) });
});

route('GET', '/api/meta', async (req, res) => {
  send(res, 200, { categories: FEEDBACK_CATEGORIES, statuses: FEEDBACK_STATUSES, staffLogin: onionAuth.enabled ? 'onionrings' : 'password' });
});

// --- sondaggi ---
route('GET', '/api/surveys', async (req, res) => {
  const user = await requireUser(req);
  const list = db.surveys
    .filter((s) => user.role === 'admin' || s.status !== 'draft')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((s) => surveyView(s, user));
  send(res, 200, { surveys: list });
});

function createSurvey(body, creator) {
  const title = str(body.title, 'domanda', { min: 3, max: 200 });
  const description = body.description === undefined || body.description === '' ? '' : str(body.description, 'dettagli', { min: 0, max: 1000 });
  const rawOptions = Array.isArray(body.options) && body.options.length ? body.options : ['Sì', 'No'];
  const labels = [...new Set(rawOptions.map((o, i) => str(o, `opzione ${i + 1}`, { max: 100 })))];
  if (labels.length < 2 || labels.length > 10) throw new HttpError(400, 'Servono da 2 a 10 opzioni diverse.');
  const survey = {
    id: id(),
    title,
    description,
    options: labels.map((label) => ({ id: id(), label })),
    status: 'open',
    createdBy: creator.id,
    createdAt: now(),
  };
  store.mutate(() => db.surveys.push(survey));
  return survey;
}

route('POST', '/api/surveys', async (req, res) => {
  const admin = await requireUser(req, 'admin');
  const body = await readJson(req);
  send(res, 201, { survey: surveyView(createSurvey(body, admin), admin) });
});

route('PATCH', '/api/surveys/:id', async (req, res, p) => {
  const admin = await requireUser(req, 'admin');
  const body = await readJson(req);
  const survey = db.surveys.find((s) => s.id === p.id);
  if (!survey) throw new HttpError(404, 'Sondaggio non trovato.');
  if (!['open', 'closed'].includes(body.status)) throw new HttpError(400, 'Stato non valido.');
  survey.status = body.status;
  store.save();
  send(res, 200, { survey: surveyView(survey, admin) });
});

route('DELETE', '/api/surveys/:id', async (req, res, p) => {
  await requireUser(req, 'admin');
  const idx = db.surveys.findIndex((s) => s.id === p.id);
  if (idx < 0) throw new HttpError(404, 'Sondaggio non trovato.');
  db.surveys.splice(idx, 1);
  db.votes = db.votes.filter((v) => v.surveyId !== p.id);
  store.save();
  send(res, 200, { ok: true });
});

route('POST', '/api/surveys/:id/vote', async (req, res, p) => {
  const user = await requireUser(req, 'student');
  const body = await readJson(req);
  const survey = db.surveys.find((s) => s.id === p.id);
  if (!survey) throw new HttpError(404, 'Sondaggio non trovato.');
  if (survey.status !== 'open') throw new HttpError(409, 'Questo sondaggio è chiuso.');
  if (!survey.options.some((o) => o.id === body.optionId)) throw new HttpError(400, 'Opzione non valida.');
  const existing = db.votes.find((v) => v.surveyId === survey.id && v.userId === user.id);
  if (existing) {
    existing.optionId = body.optionId; // si può cambiare voto finché il sondaggio è aperto
    existing.at = now();
  } else {
    db.votes.push({ surveyId: survey.id, userId: user.id, optionId: body.optionId, at: now() });
  }
  store.save();
  send(res, 200, { survey: surveyView(survey, user) });
});

// --- feedback ---
route('GET', '/api/feedback', async (req, res) => {
  const user = await requireUser(req);
  const isAdmin = user.role === 'admin';
  const list = db.feedback
    .filter((f) => isAdmin || isOwner(f, user))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((f) => feedbackView(f, isAdmin));
  send(res, 200, { feedback: list });
});

route('POST', '/api/feedback', async (req, res) => {
  const user = await requireUser(req, 'student');
  const body = await readJson(req);
  const category = FEEDBACK_CATEGORIES.includes(body.category) ? body.category : 'altro';
  if (body.anonymous !== undefined && typeof body.anonymous !== 'boolean') throw new HttpError(400, 'Il campo "anonimo" non è valido.');
  if (bucket(`fb:${user.id}`).count >= LIMITS.feedbackPerUser) {
    throw new HttpError(429, 'Hai inviato molti feedback in poco tempo. Riprova tra qualche minuto.');
  }
  const fb = {
    id: id(),
    ...(body.anonymous === true ? { ownerTag: anonTag(user.id) } : { userId: user.id }),
    category,
    title: str(body.title, 'cosa non ti piace', { min: 3, max: 120 }),
    description: str(body.description, 'descrizione', { min: 10, max: 2000 }),
    anonymous: body.anonymous === true,
    status: 'nuovo',
    adminReply: '',
    createdAt: now(),
    updatedAt: now(),
  };
  store.mutate(() => db.feedback.push(fb));
  hit(`fb:${user.id}`);
  send(res, 201, { feedback: feedbackView(fb, false) });
});

route('PATCH', '/api/feedback/:id', async (req, res, p) => {
  await requireUser(req, 'admin');
  const body = await readJson(req);
  const fb = db.feedback.find((f) => f.id === p.id);
  if (!fb) throw new HttpError(404, 'Feedback non trovato.');
  // Prima si valida tutto, poi si modifica: una richiesta rifiutata non deve lasciare modifiche parziali.
  if (body.status !== undefined && !FEEDBACK_STATUSES.includes(body.status)) throw new HttpError(400, 'Stato non valido.');
  if (body.adminReply !== undefined && typeof body.adminReply !== 'string') throw new HttpError(400, 'Risposta non valida.');
  if (body.adminReply !== undefined && body.adminReply.trim().length > 2000) {
    throw new HttpError(400, 'La risposta è troppo lunga (massimo 2000 caratteri).');
  }
  store.mutate(() => {
    if (body.status !== undefined) fb.status = body.status;
    if (body.adminReply !== undefined) fb.adminReply = body.adminReply.trim();
    fb.updatedAt = now();
  });
  send(res, 200, { feedback: feedbackView(fb, true) });
});

// --- moduli (SurveyJS) ---
function formSummary(f) {
  const count = db.formResponses.filter((r) => r.formId === f.id).length;
  return {
    id: f.id, slug: f.slug, title: f.title, description: forms.text(f.model.description),
    status: f.status, questions: forms.questions(f.model).length, responses: count,
    createdAt: f.createdAt, updatedAt: f.updatedAt,
  };
}
const findForm = (key) => db.forms.find((f) => f.id === key || f.slug === key);

route('GET', '/api/forms', async (req, res) => {
  const user = await requireUser(req);
  const list = db.forms
    .filter((f) => user.role === 'admin' || f.status === 'open')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((f) => {
      const out = formSummary(f);
      if (user.role !== 'admin') {
        delete out.responses;
        out.answered = db.formResponses.some((r) => r.formId === f.id && r.userId === user.id);
      }
      return out;
    });
  send(res, 200, { forms: list });
});

// Pubblico: il modulo si apre dal link condiviso anche prima di inserire l'email.
route('GET', '/api/forms/:key/public', async (req, res, p) => {
  const f = findForm(p.key);
  if (!f) throw new HttpError(404, 'Modulo non trovato.');
  const user = await currentUser(req);
  const mine = user ? db.formResponses.find((r) => r.formId === f.id && r.userId === user.id) : null;
  send(res, 200, {
    form: { id: f.id, slug: f.slug, title: f.title, status: f.status, model: f.model },
    user: user ? publicUser(user) : null,
    myResponse: mine ? { data: mine.data, updatedAt: mine.updatedAt } : null,
    emailDomains: ALLOWED_DOMAINS,
  });
});

route('PUT', '/api/forms/:key/response', async (req, res, p) => {
  const user = await requireUser(req, 'student');
  const body = await readJson(req);
  const f = findForm(p.key);
  if (!f) throw new HttpError(404, 'Modulo non trovato.');
  if (f.status !== 'open') throw new HttpError(409, 'Questo modulo è chiuso e non accetta più risposte.');
  if (ALLOWED_DOMAINS.length && !ALLOWED_DOMAINS.includes(user.email.split('@')[1])) {
    throw new HttpError(403, `Per rispondere entra con la tua email universitaria (${ALLOWED_DOMAINS.map((d) => '@' + d).join(', ')}).`);
  }
  if (bucket(`form:${user.id}`).count >= LIMITS.formSavesPerUser) throw tooMany();
  const data = forms.validateResponse(f.model, body.data);
  let r = db.formResponses.find((x) => x.formId === f.id && x.userId === user.id);
  const created = !r;
  store.mutate(() => {
    if (r) {
      r.data = data;
      r.updatedAt = now();
    } else {
      r = { id: id(), formId: f.id, userId: user.id, data, createdAt: now(), updatedAt: now() };
      db.formResponses.push(r);
    }
  });
  hit(`form:${user.id}`);
  send(res, created ? 201 : 200, { myResponse: { data: r.data, updatedAt: r.updatedAt } });
});

function createForm(model, slugHint, creator) {
  forms.validateModel(model);
  const slug = forms.slugify(slugHint || model.title);
  if (db.forms.some((f) => f.slug === slug)) throw new HttpError(409, `Esiste già un modulo con l'indirizzo /s/${slug}.`);
  const f = { id: id(), slug, title: forms.text(model.title).trim().slice(0, 200), model, status: 'open', createdBy: creator.id, createdAt: now(), updatedAt: now() };
  store.mutate(() => db.forms.push(f));
  return f;
}

function updateForm(f, { status, model }) {
  if (status !== undefined && !['open', 'closed'].includes(status)) throw new HttpError(400, 'Stato non valido.');
  if (model !== undefined) forms.validateModel(model);
  store.mutate(() => {
    if (status !== undefined) f.status = status;
    if (model !== undefined) {
      f.model = model;
      f.title = forms.text(model.title).trim().slice(0, 200);
    }
    f.updatedAt = now();
  });
  return f;
}

route('POST', '/api/forms', async (req, res) => {
  const admin = await requireUser(req, 'admin');
  const body = await readJson(req, MAX_FORM_BODY);
  send(res, 201, { form: formSummary(createForm(body.model, body.slug, admin)) });
});

route('PATCH', '/api/forms/:id', async (req, res, p) => {
  await requireUser(req, 'admin');
  const body = await readJson(req, MAX_FORM_BODY);
  const f = db.forms.find((x) => x.id === p.id);
  if (!f) throw new HttpError(404, 'Modulo non trovato.');
  send(res, 200, { form: formSummary(updateForm(f, { status: body.status, model: body.model })) });
});

route('DELETE', '/api/forms/:id', async (req, res, p) => {
  await requireUser(req, 'admin');
  const idx = db.forms.findIndex((x) => x.id === p.id);
  if (idx < 0) throw new HttpError(404, 'Modulo non trovato.');
  store.mutate(() => {
    db.forms.splice(idx, 1);
    db.formResponses = db.formResponses.filter((r) => r.formId !== p.id);
  });
  send(res, 200, { ok: true });
});

route('GET', '/api/forms/:id/results', async (req, res, p) => {
  await requireUser(req, 'admin');
  const f = db.forms.find((x) => x.id === p.id);
  if (!f) throw new HttpError(404, 'Modulo non trovato.');
  const responses = db.formResponses.filter((r) => r.formId === f.id);
  send(res, 200, { form: { ...formSummary(f), model: f.model }, results: forms.summarize(f.model, responses) });
});

route('GET', '/api/forms/:id/export', async (req, res, p) => {
  await requireUser(req, 'admin');
  const f = db.forms.find((x) => x.id === p.id);
  if (!f) throw new HttpError(404, 'Modulo non trovato.');
  const rows = db.formResponses.filter((r) => r.formId === f.id).map((r) => {
    const u = db.users.find((x) => x.id === r.userId);
    return { ...r, email: u ? u.email : '', name: u ? u.name : '' };
  });
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${f.slug}-risposte.csv"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(forms.toCsv(f.model, rows));
});

// ---------- agenti: chiavi API e server MCP ----------
// Lo staff crea dalla dashboard chiavi personali per collegare un agente (Claude, ecc.) via MCP.
// Nel db si salva solo l'hash SHA-256 della chiave. Ogni chiamata ricontrolla che il proprietario
// sia ancora staff: con OnionRings attivo la sua email deve essere in STAFF_EMAILS.
const MCP_LIMIT_PER_TOKEN = 120; // chiamate ogni 15 minuti
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
if (!Array.isArray(db.apiTokens)) db.apiTokens = [];

function isActiveStaff(user) {
  return Boolean(user && user.role === 'admin' && (!onionAuth.enabled || (user.oidcSubject && onionAuth.isStaffEmail(user.email))));
}

function tokenView(t) {
  const owner = db.users.find((u) => u.id === t.userId);
  return { id: t.id, name: t.name, prefix: t.prefix, owner: owner ? owner.email : null, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt || null };
}

route('GET', '/api/tokens', async (req, res) => {
  await requireUser(req, 'admin');
  send(res, 200, { tokens: db.apiTokens.map(tokenView), mcpUrl: `${PUBLIC_URL || siteOrigin(req)}/mcp` });
});

route('POST', '/api/tokens', async (req, res) => {
  const admin = await requireUser(req, 'admin');
  if (!isActiveStaff(admin)) throw new HttpError(403, 'Solo lo staff entrato con OnionRings può creare chiavi per gli agenti.');
  const body = await readJson(req);
  const name = str(body.name, 'nome', { min: 2, max: 60 });
  if (db.apiTokens.filter((t) => t.userId === admin.id).length >= 20) throw new HttpError(409, 'Hai già 20 chiavi: revocane qualcuna.');
  const secret = `orf_${crypto.randomBytes(32).toString('base64url')}`;
  const t = { id: id(), name, prefix: secret.slice(0, 10), hash: hashToken(secret), userId: admin.id, createdAt: now() };
  store.mutate(() => db.apiTokens.push(t));
  // La chiave in chiaro si vede solo adesso.
  send(res, 201, { token: tokenView(t), secret, mcpUrl: `${PUBLIC_URL || siteOrigin(req)}/mcp` });
});

route('DELETE', '/api/tokens/:id', async (req, res, p) => {
  await requireUser(req, 'admin');
  const idx = db.apiTokens.findIndex((t) => t.id === p.id);
  if (idx < 0) throw new HttpError(404, 'Chiave non trovata.');
  store.mutate(() => db.apiTokens.splice(idx, 1));
  send(res, 200, { ok: true });
});

function mcpUser(req) {
  const m = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i);
  if (!m) return null;
  const hash = hashToken(m[1]);
  const t = db.apiTokens.find((x) => x.hash.length === hash.length && crypto.timingSafeEqual(Buffer.from(x.hash), Buffer.from(hash)));
  if (!t) return null;
  const user = db.users.find((u) => u.id === t.userId);
  if (!isActiveStaff(user)) return null;
  return { user, token: t };
}

const toolErr = (msg) => new ToolError(msg);
const formLink = (f) => `${PUBLIC_URL}/s/${f.slug}`;
const findFormOrFail = (slug) => {
  const f = db.forms.find((x) => x.slug === slug || x.id === slug);
  if (!f) throw toolErr(`Nessun modulo con indirizzo "${slug}". Usa list_forms per vedere quelli esistenti.`);
  return f;
};
// Gli errori di validazione del server diventano errori leggibili dall'agente.
const asTool = (fn) => async (args, ctx) => {
  try {
    return await fn(args, ctx);
  } catch (err) {
    if (err instanceof HttpError || err instanceof forms.FormError) throw toolErr(err.message);
    throw err;
  }
};

const SURVEYJS_HELP = 'Modello JSON SurveyJS: { "title": "...", "description": "...", "pages": [{ "elements": [ ... ] }] } oppure { "title": "...", "elements": [ ... ] }. '
  + 'Tipi di domanda ammessi: text, comment (testo lungo), radiogroup (scelta singola), dropdown, checkbox (scelta multipla), rating (scala, es. rateCount 5 con minRateDescription/maxRateDescription), boolean (sì/no), e panel per raggruppare. '
  + 'Ogni domanda ha "name" univoco (lettere, numeri e _), "title" e facoltativo "isRequired": true. Le scelte vanno in "choices": stringhe o { "value": "...", "text": "..." } (da 2 a 60). '
  + 'Consigli: "locale": "it", "showQuestionNumbers": "on", "completeText": "Invia le risposte"; per i rating "displayMode": "buttons".';

const mcp = createMcp([
  {
    name: 'list_forms',
    title: 'Elenca i moduli',
    description: 'Elenca i moduli a più domande (SurveyJS) con stato, numero di risposte e link pubblico.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: asTool(async () => ({ forms: db.forms.map((f) => ({ ...formSummary(f), link: formLink(f) })) })),
  },
  {
    name: 'get_form',
    title: 'Leggi un modulo',
    description: 'Restituisce il modello JSON SurveyJS di un modulo, per leggerlo o modificarlo con update_form.',
    inputSchema: { type: 'object', properties: { slug: { type: 'string', description: 'Indirizzo del modulo (la parte dopo /s/)' } }, required: ['slug'], additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: asTool(async ({ slug }) => {
      const f = findFormOrFail(String(slug || ''));
      return { form: { ...formSummary(f), link: formLink(f), model: f.model } };
    }),
  },
  {
    name: 'create_form',
    title: 'Crea un modulo',
    description: `Pubblica un nuovo modulo a più domande, aperto subito, e restituisce il link da mandare agli studenti. ${SURVEYJS_HELP}`,
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'object', description: 'Modello JSON SurveyJS del modulo' },
        slug: { type: 'string', description: 'Indirizzo facoltativo (es. "mensa-2027"); se manca si ricava dal titolo' },
      },
      required: ['model'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    handler: asTool(async ({ model, slug }, { user }) => {
      const f = createForm(model, typeof slug === 'string' ? slug : undefined, user);
      return { form: { ...formSummary(f), link: formLink(f) } };
    }),
  },
  {
    name: 'update_form',
    title: 'Modifica un modulo',
    description: `Sostituisce il modello di un modulo esistente (le risposte già date restano). ${SURVEYJS_HELP}`,
    inputSchema: {
      type: 'object',
      properties: { slug: { type: 'string' }, model: { type: 'object', description: 'Nuovo modello JSON SurveyJS completo' } },
      required: ['slug', 'model'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    handler: asTool(async ({ slug, model }) => {
      const f = updateForm(findFormOrFail(String(slug || '')), { model });
      return { form: { ...formSummary(f), link: formLink(f) } };
    }),
  },
  {
    name: 'set_form_status',
    title: 'Apri o chiudi un modulo',
    description: 'Apre ("open") o chiude ("closed") un modulo. Un modulo chiuso non accetta nuove risposte.',
    inputSchema: {
      type: 'object',
      properties: { slug: { type: 'string' }, status: { type: 'string', enum: ['open', 'closed'] } },
      required: ['slug', 'status'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: asTool(async ({ slug, status }) => {
      const f = updateForm(findFormOrFail(String(slug || '')), { status });
      return { form: { ...formSummary(f), link: formLink(f) } };
    }),
  },
  {
    name: 'get_form_results',
    title: 'Risultati di un modulo',
    description: 'Riepilogo delle risposte di un modulo: conteggi per ogni scelta, media delle scale, testi delle risposte aperte. Non include le email degli studenti.',
    inputSchema: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'], additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: asTool(async ({ slug }) => {
      const f = findFormOrFail(String(slug || ''));
      const responses = db.formResponses.filter((r) => r.formId === f.id);
      return { form: { ...formSummary(f), link: formLink(f) }, results: forms.summarize(f.model, responses) };
    }),
  },
  {
    name: 'list_polls',
    title: 'Elenca i sondaggi rapidi',
    description: 'Elenca i sondaggi rapidi (una domanda) con stato e voti per opzione.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    handler: asTool(async (args, { user }) => ({ polls: db.surveys.map((x) => surveyView(x, user)) })),
  },
  {
    name: 'create_poll',
    title: 'Crea un sondaggio rapido',
    description: 'Pubblica un sondaggio rapido a una domanda, visibile agli studenti nella loro area. Senza "options" le risposte sono Sì e No.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'La domanda, es. "Ti piace la nuova feature del lunedì?"' },
        description: { type: 'string', description: 'Contesto facoltativo' },
        options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 10, description: 'Risposte possibili (facoltative)' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    handler: asTool(async ({ question, description, options }, { user }) => ({
      poll: surveyView(createSurvey({ title: question, description, options }, user), user),
    })),
  },
  {
    name: 'set_poll_status',
    title: 'Apri o chiudi un sondaggio rapido',
    description: 'Chiude ("closed") o riapre ("open") un sondaggio rapido; serve l\'id da list_polls.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, status: { type: 'string', enum: ['open', 'closed'] } },
      required: ['id', 'status'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: asTool(async ({ id: pollId, status }, { user }) => {
      const x = db.surveys.find((y) => y.id === pollId);
      if (!x) throw toolErr('Sondaggio non trovato: usa list_polls per gli id.');
      if (!['open', 'closed'].includes(status)) throw toolErr('Stato non valido: usa "open" o "closed".');
      store.mutate(() => { x.status = status; });
      return { poll: surveyView(x, user) };
    }),
  },
]);

async function handleMcp(req, res) {
  const allowedOrigin = PUBLIC_URL ? new URL(PUBLIC_URL).origin : null;
  // Protezione da DNS rebinding: richieste da pagine web di altri siti rifiutate.
  if (req.headers.origin && req.headers.origin !== allowedOrigin) return send(res, 403, { error: 'Origine non ammessa.' });
  if (req.method !== 'POST') return send(res, 405, { error: 'Usa POST (MCP Streamable HTTP, senza stream).' }, { Allow: 'POST' });
  const auth = mcpUser(req);
  if (!auth) {
    return send(res, 401, { error: 'Serve una chiave valida dello staff: Authorization: Bearer orf_...' }, { 'WWW-Authenticate': 'Bearer realm="onionrings-form"' });
  }
  const key = `mcp:${auth.token.id}`;
  if (bucket(key).count >= MCP_LIMIT_PER_TOKEN) throw tooMany();
  hit(key);
  const body = await readJson(req, MAX_FORM_BODY, { allowArray: true });
  if (!auth.token.lastUsedAt || Date.now() - Date.parse(auth.token.lastUsedAt) > 60 * 1000) {
    store.mutate(() => { auth.token.lastUsedAt = now(); });
  }
  const out = await mcp.handle(body, { user: auth.user, token: auth.token });
  if (!out) {
    res.writeHead(202, { 'Cache-Control': 'no-store' });
    return res.end();
  }
  send(res, 200, out);
}

// ---------- file statici ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};
const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.svg', '.webmanifest', '.txt']);
const PAGES = { '/': 'index.html', '/admin': 'admin.html', '/studente': 'student.html' };
const CSP = "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
// SurveyJS scrive alcuni stili inline (larghezze delle colonne, variabili del tema): sulla pagina
// dei moduli si permettono gli stili inline, mentre gli script restano solo 'self'.
const FORM_CSP = CSP.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'");

// Cache in memoria dei file letti (con versione compressa e ETag), invalidata dalla data di modifica.
const fileCache = new Map();
async function loadFile(file) {
  const stat = await fs.promises.stat(file);
  if (!stat.isFile()) throw new Error('not a file');
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit;
  const raw = await fs.promises.readFile(file);
  const entry = { mtimeMs: stat.mtimeMs, size: stat.size, raw, etag: `"${crypto.createHash('sha1').update(raw).digest('base64url')}"` };
  if (COMPRESSIBLE.has(path.extname(file)) && raw.length > 1024) entry.gz = zlib.gzipSync(raw, { level: 9 });
  fileCache.set(file, entry);
  return entry;
}

function siteOrigin(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const host = String(req.headers.host || '');
  const safeHost = /^[a-z0-9.-]+(:\d+)?$/i.test(host) ? host : 'localhost';
  const proto = TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  return `${proto}://${safeHost}`;
}

const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Le pagine HTML hanno segnaposto %NOME% per i meta delle anteprime (Open Graph / Twitter).
function renderPage(html, vars) {
  return html.replace(/%([A-Z_]+)%/g, (m, k) => (vars[k] !== undefined ? escHtml(vars[k]) : m));
}

const DEFAULT_META = {
  TITLE: 'Dicci la tua · OnionRings x UNIMI',
  DESCRIPTION: 'Sondaggi e segnalazioni per gli studenti della Statale di Milano, a cura di OnionRings.',
  IMAGE_PATH: '/og/default.png',
};

function pageVars(req, pathname, extra = {}) {
  const origin = siteOrigin(req);
  const meta = { ...DEFAULT_META, ...extra };
  return {
    ORIGIN: origin,
    TITLE: meta.TITLE,
    DESCRIPTION: meta.DESCRIPTION,
    URL: origin + pathname,
    IMAGE: origin + meta.IMAGE_PATH,
    IMAGE_ALT: meta.IMAGE_ALT || meta.TITLE,
    FORM_TITLE: meta.FORM_TITLE || '',
    FORM_DESC: meta.FORM_DESC || meta.DESCRIPTION,
  };
}

function writeBody(req, res, status, headers, raw, gz) {
  const acceptsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  const body = gz && acceptsGzip ? gz : raw;
  res.writeHead(status, {
    ...headers,
    ...(gz ? { Vary: 'Accept-Encoding' } : {}),
    ...(gz && acceptsGzip ? { 'Content-Encoding': 'gzip' } : {}),
    'Content-Length': body.length,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

const securityHeaders = (csp) => ({
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': csp,
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
});

async function servePage(req, res, pathname, fileName, { status = 200, csp = CSP, meta } = {}) {
  const entry = await loadFile(path.join(PUBLIC_DIR, fileName));
  const html = Buffer.from(renderPage(entry.raw.toString('utf8'), pageVars(req, pathname, meta)));
  writeBody(req, res, status, {
    'Content-Type': MIME['.html'],
    'Cache-Control': 'no-cache',
    ...securityHeaders(csp),
  }, html, zlib.gzipSync(html));
}

// Taglia a fine parola con i puntini: le anteprime social mostrano circa 160 caratteri.
function clip(s, max) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1).replace(/[\s,.;:!?]+\S*$/, '')}…`;
}

function formPageMeta(f) {
  const ogFile = path.join(PUBLIC_DIR, 'og', `${f.slug}.png`);
  return {
    TITLE: `${f.title} · OnionRings x UNIMI`,
    DESCRIPTION: clip(forms.text(f.model.description), 160) || 'Un modulo di pochi minuti per gli studenti della Statale.',
    FORM_DESC: forms.text(f.model.description),
    IMAGE_PATH: fs.existsSync(ogFile) ? `/og/${f.slug}.png` : DEFAULT_META.IMAGE_PATH,
    IMAGE_ALT: f.title,
    FORM_TITLE: f.title,
  };
}

async function serveStatic(req, res, pathname) {
  // Con OnionRings attivo, chi apre /admin senza una sessione staff valida va dritto al login OnionRings.
  if (pathname === '/admin' && onionAuth.enabled) {
    const user = await currentUser(req).catch(() => null);
    if (!user || user.role !== 'admin') return redirect(res, '/auth/login');
  }
  if (PAGES[pathname]) return servePage(req, res, pathname, PAGES[pathname]);
  const formMatch = pathname.match(/^\/s\/([a-z0-9-]{1,60})\/?$/);
  if (formMatch) {
    const f = db.forms.find((x) => x.slug === formMatch[1]);
    return servePage(req, res, pathname, 'form.html', {
      status: f ? 200 : 404,
      csp: FORM_CSP,
      meta: f ? formPageMeta(f) : { TITLE: 'Modulo non trovato · OnionRings x UNIMI', FORM_TITLE: 'Modulo non trovato', DESCRIPTION: 'Controlla il link che ti hanno mandato.' },
    });
  }
  const file = pathname === '/icon.svg' ? path.join(PUBLIC_DIR, 'brand', 'favicon.svg') : path.join(PUBLIC_DIR, pathname);
  const ext = path.extname(file);
  if (!file.startsWith(PUBLIC_DIR + path.sep) || ext === '.html') return send(res, 404, { error: 'Non trovato.' });
  let entry;
  try {
    entry = await loadFile(file);
  } catch {
    return send(res, 404, { error: 'Pagina non trovata.' });
  }
  // Librerie e font hanno la versione nel percorso o non cambiano: si tengono in cache a lungo.
  const longLived = pathname.startsWith('/vendor/') || pathname.startsWith('/fonts/');
  const cacheControl = longLived ? 'public, max-age=31536000, immutable'
    : ['.png', '.ico'].includes(ext) || pathname.startsWith('/brand/') ? 'public, max-age=86400' : 'no-cache';
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': cacheControl,
    ETag: entry.etag,
    ...securityHeaders(CSP),
  };
  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, { ETag: entry.etag, 'Cache-Control': cacheControl });
    return res.end();
  }
  writeBody(req, res, 200, headers, entry.raw, entry.gz);
}

const server = http.createServer(async (req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    return send(res, 400, { error: 'URL non valido.' });
  }
  if (pathname.includes('\0')) return send(res, 400, { error: 'URL non valido.' });
  try {
    if (pathname === '/health') return send(res, 200, { ok: true });
    if (pathname === '/mcp') return await handleMcp(req, res);
    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Metodo non consentito.' });
      const search = new URL(req.url, 'http://x').search;
      if (pathname === '/auth/login') return await handleAuthLogin(req, res);
      if (pathname === '/auth/callback') return await handleAuthCallback(req, res, search);
      if (pathname === '/auth/logged-out') return handleLoggedOut(req, res, search);
      return await serveStatic(req, res, pathname);
    }
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = pathname.match(r.re);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]]));
      return await r.handler(req, res, params);
    }
    throw new HttpError(404, 'Endpoint non trovato.');
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, { error: err.message });
    if (err instanceof forms.FormError) return send(res, 400, { error: err.message });
    console.error(err);
    if (!res.headersSent) send(res, 500, { error: 'Errore interno. Riprova tra poco.' });
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => console.log(`FeedBack OnionRings x UNIMI su http://${HOST}:${PORT}`));
}

module.exports = { server };
