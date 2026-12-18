'use strict';
// Utilità condivise dalle pagine. Tutto il testo utente va inserito con textContent (mai innerHTML).

async function api(method, url, body, { redirectOn401 = true } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new Error('Connessione non riuscita. Controlla la rete e riprova.');
  }
  const data = await res.json().catch(() => ({}));
  // Sessione scaduta (es. riavvio del server) su una pagina protetta: torna al login.
  if (redirectOn401 && res.status === 401 && location.pathname !== '/' && url !== '/api/me') {
    location.replace('/');
  }
  if (!res.ok) {
    const err = new Error(data.error || 'Qualcosa non ha funzionato. Riprova.');
    err.status = res.status;
    throw err;
  }
  return data;
}

// Crea un elemento: el('div', { class: 'card' }, 'testo', figlio, ...)
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const dateFmt = new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeStyle: 'short' });
const fmtDate = (iso) => dateFmt.format(new Date(iso));

const STATUS_LABEL = { nuovo: 'Nuovo', in_lavorazione: 'In lavorazione', risolto: 'Risolto', archiviato: 'Archiviato' };
const CATEGORY_LABEL = { didattica: 'Didattica', servizi: 'Servizi', piattaforma: 'Piattaforma', strutture: 'Strutture', altro: 'Altro' };

let toastTimer;
function toast(message) {
  let t = document.querySelector('.toast');
  if (!t) {
    t = el('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
    document.body.append(t);
  }
  t.textContent = message;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2500);
}

// Verifica la sessione e il ruolo; reindirizza se non corrisponde.
async function requireRole(role) {
  try {
    const { user } = await api('GET', '/api/me');
    if (user.role !== role) {
      location.replace(user.role === 'admin' ? '/admin' : '/studente');
      return null;
    }
    document.getElementById('user-name').textContent = user.name;
    const avatar = document.getElementById('avatar');
    if (avatar) avatar.textContent = initials(user.name);
    document.getElementById('logout').addEventListener('click', async () => {
      const out = await api('POST', '/api/logout', {}).catch(() => null);
      // Per lo staff OnionRings il server indica dove chiudere la sessione centrale.
      location.assign(out && typeof out.redirect === 'string' && /^(https:\/\/|\/(?!\/))/.test(out.redirect) ? out.redirect : '/');
    });
    return user;
  } catch (err) {
    // Solo una sessione assente/scaduta riporta al login; per altri errori mostra un messaggio.
    if (err.status === 401) {
      location.replace('/');
    } else {
      document.querySelector('main').replaceChildren(
        errorState(`Impossibile caricare la pagina. ${err.message}`, () => location.reload()));
    }
    return null;
  }
}

function setupTabs() {
  const tabs = [...document.querySelectorAll('.tab')];
  const show = (name) => {
    for (const t of tabs) {
      const active = t.dataset.tab === name;
      t.setAttribute('aria-selected', String(active));
      document.getElementById(`panel-${t.dataset.tab}`).classList.toggle('hidden', !active);
    }
    try { sessionStorage.setItem(`tab:${location.pathname}`, name); } catch {}
  };
  tabs.forEach((t) => t.addEventListener('click', () => {
    show(t.dataset.tab);
    document.dispatchEvent(new CustomEvent('tabchange', { detail: t.dataset.tab }));
  }));
  let saved = null;
  try { saved = sessionStorage.getItem(`tab:${location.pathname}`); } catch {}
  show(tabs.some((t) => t.dataset.tab === saved) ? saved : tabs[0].dataset.tab);
}

// Rende le opzioni di un sondaggio come barre con conteggi (se disponibili).
function renderOptions(survey, onPick) {
  const total = survey.totalVotes || 0;
  return el('div', { class: 'options' },
    survey.options.map((o) => {
      const hasCounts = typeof o.votes === 'number';
      const pct = hasCounts && total ? Math.round((o.votes / total) * 100) : 0;
      const mine = survey.myVote === o.id;
      const bar = el('span', { class: 'bar' });
      bar.style.width = `${pct}%`;
      return el('button', {
        type: 'button',
        class: `option${mine ? ' mine' : ''}`,
        disabled: !onPick,
        'aria-pressed': onPick ? String(mine) : undefined,
        onclick: onPick ? () => onPick(o.id) : undefined,
      },
      bar,
      el('span', {}, o.label, mine ? el('span', { class: 'tick', 'aria-label': 'la tua risposta' }, icon('check')) : null),
      hasCounts ? el('span', { class: 'count' }, `${o.votes} · ${pct}%`) : null);
    }));
}

// Stato di errore con pulsante per riprovare.
function errorState(message, retry) {
  return el('div', { class: 'empty' },
    el('p', {}, message),
    el('button', { type: 'button', onclick: retry }, 'Riprova'));
}

// Stato vuoto con la mascotte: titolo, frase e (facoltativo) un'azione.
function emptyState(title, text, action) {
  return el('div', { class: 'empty' },
    el('img', { src: '/brand/mascotte-bg.svg', alt: '', width: '88', height: '88' }),
    el('strong', {}, title),
    text ? el('p', {}, text) : null,
    action || null);
}

function initials(name) {
  return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
}

// Icone a tratto disegnate qui (niente librerie esterne, CSP 'self').
const ICONS = {
  check: 'M5 12.5l4.5 4.5L19 7.5',
  send: 'M4 12l16-8-6 16-2.5-6.5L4 12z',
  plus: 'M12 5v14M5 12h14',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}
