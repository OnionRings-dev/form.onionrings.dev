'use strict';

(async () => {
  const user = await requireRole('admin');
  if (!user) return;
  setupTabs();

  const { categories, statuses } = await api('GET', '/api/meta');
  const fStatus = document.getElementById('filter-status');
  const fCategory = document.getElementById('filter-category');
  for (const s of statuses) fStatus.append(el('option', { value: s }, STATUS_LABEL[s] || s));
  for (const c of categories) fCategory.append(el('option', { value: c }, CATEGORY_LABEL[c] || c));
  fStatus.addEventListener('change', renderFeedback);
  fCategory.addEventListener('change', renderFeedback);

  let feedback = [];
  let formsList = [];
  let surveys = [];
  // Bozze non salvate per feedback (risposta e stato): sopravvivono a filtri e ri-render.
  const drafts = new Map();

  function renderStats() {
    const tile = (label, value, accent) => el('div', { class: `stat${accent ? ' stat--accent' : ''}` },
      el('p', { class: 'stat__value' }, value), el('p', { class: 'stat__label' }, label));
    const fresh = feedback.filter((f) => f.status === 'nuovo').length;
    document.getElementById('stats').replaceChildren(
      tile('segnalazioni nuove', fresh, true),
      tile('in lavorazione', feedback.filter((f) => f.status === 'in_lavorazione').length),
      tile('segnalazioni in tutto', feedback.length),
      tile('sondaggi aperti', surveys.filter((s) => s.status === 'open').length),
      tile('voti raccolti', surveys.reduce((n, s) => n + (s.totalVotes || 0), 0)),
      tile('risposte ai moduli', formsList.reduce((n, f) => n + (f.responses || 0), 0)));
    const badge = document.getElementById('new-count');
    badge.textContent = fresh;
    badge.classList.toggle('hidden', !fresh);
  }

  // ---------- feedback ----------
  async function loadFeedback() {
    try {
      ({ feedback } = await api('GET', '/api/feedback'));
      renderFeedback();
      renderStats();
    } catch (err) {
      document.getElementById('feedback-list').replaceChildren(errorState(`Impossibile caricare i feedback. ${err.message}`, loadFeedback));
    }
  }

  function renderFeedback() {
    const list = feedback.filter((f) => (!fStatus.value || f.status === fStatus.value) && (!fCategory.value || f.category === fCategory.value));
    const box = document.getElementById('feedback-list');
    if (!list.length) {
      box.replaceChildren(feedback.length
        ? emptyState('Niente con questi filtri', 'Prova a togliere un filtro.')
        : emptyState('Ancora nessuna segnalazione', 'Le segnalazioni degli studenti arrivano qui.'));
      return;
    }
    box.replaceChildren(...list.map(feedbackCard));
  }

  function feedbackCard(f) {
    const draft = drafts.get(f.id) || { status: f.status, adminReply: f.adminReply };
    const statusSel = el('select', { 'aria-label': 'Stato della segnalazione' },
      statuses.map((s) => el('option', { value: s, selected: s === draft.status }, STATUS_LABEL[s] || s)));
    const reply = el('textarea', { 'aria-label': 'Risposta allo studente', maxlength: '2000', placeholder: 'Rispondi allo studente (la vedrà nella sua area)' });
    reply.value = draft.adminReply;
    const remember = () => drafts.set(f.id, { status: statusSel.value, adminReply: reply.value });
    statusSel.addEventListener('change', remember);
    reply.addEventListener('input', remember);
    const save = el('button', { type: 'button', class: 'dark' }, 'Salva risposta');
    save.addEventListener('click', async () => {
      save.disabled = true;
      try {
        const { feedback: updated } = await api('PATCH', `/api/feedback/${f.id}`, { status: statusSel.value, adminReply: reply.value });
        drafts.delete(f.id);
        feedback = feedback.map((x) => (x.id === updated.id ? updated : x));
        // Sostituisce solo questa card, così il testo scritto nelle altre resta dov'è.
        const matches = (!fStatus.value || updated.status === fStatus.value) && (!fCategory.value || updated.category === fCategory.value);
        if (matches) card.replaceWith(feedbackCard(updated));
        else card.remove();
        renderStats();
        toast('Risposta salvata');
      } catch (err) {
        toast(err.message);
        save.disabled = false;
      }
    });
    const author = f.author ? `${f.author.name} · ${f.author.email}` : 'Anonimo';
    const card = el('article', { class: 'card' },
      el('div', { class: 'card__head' },
        el('h3', {}, f.title),
        el('span', { class: `badge ${f.status}` }, STATUS_LABEL[f.status] || f.status)),
      el('p', { class: 'meta' },
        el('span', {}, CATEGORY_LABEL[f.category] || f.category),
        el('span', {}, author),
        el('span', {}, fmtDate(f.createdAt))),
      el('p', { class: 'desc' }, f.description),
      reply,
      el('div', { class: 'row' }, statusSel, save));
    return card;
  }

  // ---------- sondaggi ----------
  async function loadSurveys() {
    try {
      ({ surveys } = await api('GET', '/api/surveys'));
    } catch (err) {
      document.getElementById('admin-surveys').replaceChildren(errorState(`Impossibile caricare i sondaggi. ${err.message}`, loadSurveys));
      return;
    }
    const box = document.getElementById('admin-surveys');
    box.replaceChildren(...(surveys.length
      ? surveys.map(surveyCard)
      : [emptyState('Nessun sondaggio', 'Scrivi la prima domanda nel modulo qui accanto.')]));
    renderStats();
  }

  function surveyCard(s) {
    const isOpen = s.status === 'open';
    const toggle = el('button', { type: 'button' }, isOpen ? 'Chiudi sondaggio' : 'Riapri sondaggio');
    toggle.addEventListener('click', async () => {
      toggle.disabled = del.disabled = true;
      try {
        await api('PATCH', `/api/surveys/${s.id}`, { status: isOpen ? 'closed' : 'open' });
        toast(isOpen ? 'Sondaggio chiuso' : 'Sondaggio riaperto');
        await loadSurveys();
      } catch (err) {
        toast(err.message);
        toggle.disabled = del.disabled = false;
      }
    });
    const del = el('button', { type: 'button', class: 'danger' }, 'Elimina sondaggio');
    del.addEventListener('click', async () => {
      if (!confirm(`Eliminare il sondaggio "${s.title}" e tutte le sue risposte? L'operazione non si può annullare.`)) return;
      toggle.disabled = del.disabled = true;
      try {
        await api('DELETE', `/api/surveys/${s.id}`);
        toast('Sondaggio eliminato');
        await loadSurveys();
      } catch (err) {
        toast(err.message);
        toggle.disabled = del.disabled = false;
      }
    });
    return el('article', { class: 'card' },
      el('div', { class: 'card__head' },
        el('h3', {}, s.title),
        el('span', { class: `badge ${s.status}` }, isOpen ? 'Aperto' : 'Chiuso')),
      s.description ? el('p', { class: 'desc muted' }, s.description) : null,
      renderOptions(s, null),
      el('p', { class: 'survey-foot' }, `${s.totalVotes} ${s.totalVotes === 1 ? 'voto' : 'voti'} · pubblicato il ${fmtDate(s.createdAt)}`),
      el('div', { class: 'row' }, toggle, del));
  }

  const form = document.getElementById('survey-form');
  const errorEl = document.getElementById('survey-error');
  form.addEventListener('input', () => { errorEl.textContent = ''; });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const options = String(fd.get('options') || '').split('\n').map((o) => o.trim()).filter(Boolean);
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await api('POST', '/api/surveys', {
        title: fd.get('title'),
        description: fd.get('description'),
        options: options.length ? options : undefined,
      });
      form.reset();
      toast('Sondaggio pubblicato');
      loadSurveys();
    } catch (err) {
      errorEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- moduli (SurveyJS) ----------
  const openResults = new Set();

  async function loadForms() {
    const box = document.getElementById('forms-list');
    try {
      ({ forms: formsList } = await api('GET', '/api/forms'));
    } catch (err) {
      box.replaceChildren(errorState(`Impossibile caricare i moduli. ${err.message}`, loadForms));
      return;
    }
    box.replaceChildren(...(formsList.length
      ? formsList.map(formCard)
      : [emptyState('Nessun modulo', 'Incolla un modello SurveyJS qui sotto per pubblicarne uno.')]));
    renderStats();
  }

  function formCard(f) {
    const isOpen = f.status === 'open';
    const link = `${location.origin}/s/${f.slug}`;
    const results = el('div', { class: 'stack results hidden' });
    const toggleResults = el('button', { type: 'button', class: 'dark', 'aria-expanded': 'false' }, 'Vedi risultati');
    async function showResults() {
      toggleResults.disabled = true;
      try {
        const data = await api('GET', `/api/forms/${f.id}/results`);
        results.replaceChildren(...renderResults(data.results));
        results.classList.remove('hidden');
        toggleResults.textContent = 'Nascondi risultati';
        toggleResults.setAttribute('aria-expanded', 'true');
        openResults.add(f.id);
      } catch (err) {
        toast(err.message);
      } finally {
        toggleResults.disabled = false;
      }
    }
    toggleResults.addEventListener('click', () => {
      if (!results.classList.contains('hidden')) {
        results.classList.add('hidden');
        toggleResults.textContent = 'Vedi risultati';
        toggleResults.setAttribute('aria-expanded', 'false');
        openResults.delete(f.id);
      } else showResults();
    });
    const copy = el('button', { type: 'button' }, 'Copia link');
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(link);
        toast('Link copiato');
      } catch {
        toast(link);
      }
    });
    const status = el('button', { type: 'button' }, isOpen ? 'Chiudi modulo' : 'Riapri modulo');
    const del = el('button', { type: 'button', class: 'danger' }, 'Elimina modulo');
    const busy = (on) => { status.disabled = del.disabled = on; };
    status.addEventListener('click', async () => {
      busy(true);
      try {
        await api('PATCH', `/api/forms/${f.id}`, { status: isOpen ? 'closed' : 'open' });
        toast(isOpen ? 'Modulo chiuso: non accetta più risposte' : 'Modulo riaperto');
        await loadForms();
      } catch (err) {
        toast(err.message);
        busy(false);
      }
    });
    del.addEventListener('click', async () => {
      if (!confirm(`Eliminare il modulo "${f.title}" e tutte le sue ${f.responses} risposte? L'operazione non si può annullare.`)) return;
      busy(true);
      try {
        await api('DELETE', `/api/forms/${f.id}`);
        openResults.delete(f.id);
        toast('Modulo eliminato');
        await loadForms();
      } catch (err) {
        toast(err.message);
        busy(false);
      }
    });
    const card = el('article', { class: 'card' },
      el('div', { class: 'card__head' },
        el('h3', {}, f.title),
        el('span', { class: `badge ${f.status}` }, isOpen ? 'Aperto' : 'Chiuso')),
      el('p', { class: 'meta' },
        el('span', {}, `${f.responses} ${f.responses === 1 ? 'risposta' : 'risposte'}`),
        el('span', {}, `${f.questions} domande`),
        el('span', {}, `creato il ${fmtDate(f.createdAt)}`)),
      el('div', { class: 'linkbox' },
        el('a', { href: `/s/${f.slug}`, target: '_blank', rel: 'noopener' }, link),
        copy),
      el('div', { class: 'row' },
        toggleResults,
        el('a', { class: 'btn', href: `/api/forms/${f.id}/export`, download: `${f.slug}-risposte.csv` }, 'Scarica CSV'),
        status, del),
      results);
    if (openResults.has(f.id)) showResults();
    return card;
  }

  function renderResults(list) {
    return list.map((q, i) => {
      const head = el('div', { class: 'result__head' },
        el('h4', {}, `${i + 1}. ${q.title}`),
        el('span', { class: 'muted small' }, `${q.answered} ${q.answered === 1 ? 'risposta' : 'risposte'}${q.average !== undefined ? ` · media ${String(q.average).replace('.', ',')}` : ''}`));
      if (q.texts) {
        return el('section', { class: 'result' }, head, q.texts.length
          ? el('ul', { class: 'quotes' }, q.texts.map((t) => el('li', {}, el('p', {}, t.text), el('span', { class: 'muted small' }, fmtDate(t.at)))))
          : el('p', { class: 'muted small' }, 'Ancora nessuna risposta scritta.'));
      }
      const asSurvey = { options: q.options.map((o, k) => ({ id: String(k), label: o.label, votes: o.count })), totalVotes: q.answered, myVote: null };
      return el('section', { class: 'result' }, head, renderOptions(asSurvey, null));
    });
  }

  const createForm = document.getElementById('form-create');
  const createError = document.getElementById('form-create-error');
  createForm.addEventListener('input', () => { createError.textContent = ''; });
  createForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(createForm);
    let model;
    try {
      model = JSON.parse(String(fd.get('model') || ''));
    } catch {
      createError.textContent = 'Il modello non è un JSON valido. Controlla virgole e virgolette.';
      return;
    }
    const btn = createForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const { form: created } = await api('POST', '/api/forms', { slug: fd.get('slug') || undefined, model });
      createForm.reset();
      document.getElementById('form-new').open = false;
      toast(`Modulo pubblicato su /s/${created.slug}`);
      await loadForms();
    } catch (err) {
      createError.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- agenti (chiavi MCP) ----------
  let mcpUrl = `${location.origin}/mcp`;
  async function loadTokens() {
    const box = document.getElementById('token-list');
    let tokens;
    try {
      ({ tokens, mcpUrl } = await api('GET', '/api/tokens'));
    } catch (err) {
      box.replaceChildren(errorState(`Impossibile caricare le chiavi. ${err.message}`, loadTokens));
      return;
    }
    box.replaceChildren(...(tokens.length ? tokens.map(tokenCard) : [emptyState('Nessuna chiave', 'Crea una chiave per collegare il tuo agente.')]));
  }

  function tokenCard(t) {
    const revoke = el('button', { type: 'button', class: 'danger' }, 'Revoca');
    revoke.addEventListener('click', async () => {
      if (!confirm(`Revocare la chiave "${t.name}"? L'agente che la usa perderà subito l'accesso.`)) return;
      revoke.disabled = true;
      try {
        await api('DELETE', `/api/tokens/${t.id}`);
        toast('Chiave revocata');
        await loadTokens();
      } catch (err) {
        toast(err.message);
        revoke.disabled = false;
      }
    });
    return el('article', { class: 'card' },
      el('div', { class: 'card__head' }, el('h3', {}, t.name), revoke),
      el('p', { class: 'meta' },
        el('span', {}, `${t.prefix}…`),
        el('span', {}, t.owner || 'utente rimosso'),
        el('span', {}, `creata il ${fmtDate(t.createdAt)}`),
        el('span', {}, t.lastUsedAt ? `usata il ${fmtDate(t.lastUsedAt)}` : 'mai usata')));
  }

  function copyBlock(label, text) {
    const copy = el('button', { type: 'button' }, 'Copia');
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text);
        toast('Copiato');
      } catch {
        toast('Copia non riuscita: seleziona il testo a mano');
      }
    });
    return el('div', { class: 'stack' },
      el('div', { class: 'row spread' }, el('strong', {}, label), copy),
      el('pre', { class: 'code-block' }, text));
  }

  const tokenForm = document.getElementById('token-form');
  const tokenError = document.getElementById('token-error');
  tokenForm.addEventListener('input', () => { tokenError.textContent = ''; });
  tokenForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = tokenForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const out = await api('POST', '/api/tokens', { name: new FormData(tokenForm).get('name') });
      tokenForm.querySelector('input[name="name"]').value = '';
      const created = document.getElementById('token-created');
      const header = `Authorization: Bearer ${out.secret}`;
      created.replaceChildren(
        el('p', { class: 'staff-warn' }, 'Copia la chiave adesso: non la potrai più rivedere.'),
        copyBlock('Chiave', out.secret),
        copyBlock('Claude Code', `claude mcp add --transport http onionrings-form ${out.mcpUrl} --header "${header}"`),
        copyBlock('Altri client MCP (JSON)', JSON.stringify({ mcpServers: { 'onionrings-form': { type: 'http', url: out.mcpUrl, headers: { Authorization: `Bearer ${out.secret}` } } } }, null, 2)));
      created.classList.remove('hidden');
      await loadTokens();
    } catch (err) {
      tokenError.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  const loaders = { feedback: loadFeedback, surveys: loadSurveys, forms: loadForms, agents: loadTokens };
  document.addEventListener('tabchange', (e) => (loaders[e.detail] || loadFeedback)());
  await Promise.all([loadFeedback(), loadSurveys(), loadForms(), loadTokens()]);
})();
