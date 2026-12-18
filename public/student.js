'use strict';

(async () => {
  const user = await requireRole('student');
  if (!user) return;
  setupTabs();
  document.getElementById('hello').textContent = `Ciao, ${user.name.split(' ')[0]}.`;

  // Categorie come chip (radio), la prima selezionata.
  const { categories } = await api('GET', '/api/meta');
  const chips = document.getElementById('category');
  categories.forEach((c, i) => chips.append(el('label', { class: 'chip' },
    el('input', { type: 'radio', name: 'category', value: c, checked: i === 0 }),
    el('span', {}, CATEGORY_LABEL[c] || c))));

  // ---------- sondaggi ----------
  async function loadSurveys() {
    let surveys;
    try {
      ({ surveys } = await api('GET', '/api/surveys'));
    } catch (err) {
      document.getElementById('survey-list').replaceChildren(errorState(`Impossibile caricare i sondaggi. ${err.message}`, loadSurveys));
      return;
    }
    const open = surveys.filter((s) => s.status === 'open');
    const closed = surveys.filter((s) => s.status === 'closed');
    const list = document.getElementById('survey-list');
    list.replaceChildren(
      ...(open.length
        ? open.map(surveyCard)
        : [emptyState('Nessun sondaggio aperto', 'Appena lo staff ne lancia uno, lo trovi qui.')])
    );
    const toVote = open.filter((s) => !s.myVote).length;
    const count = document.getElementById('open-count');
    count.textContent = toVote;
    count.classList.toggle('hidden', !toVote);
    document.getElementById('closed-title').classList.toggle('hidden', !closed.length);
    document.getElementById('closed-list').replaceChildren(...closed.map(surveyCard));
  }

  function surveyCard(s) {
    const votes = (n) => `${n} ${n === 1 ? 'voto' : 'voti'}`;
    const card = el('article', { class: 'card' },
      el('div', { class: 'card__head' },
        el('h3', {}, s.title),
        el('span', { class: `badge ${s.status}` }, s.status === 'open' ? 'Aperto' : 'Chiuso')),
      s.description ? el('p', { class: 'desc muted' }, s.description) : null,
      renderOptions(s, s.status === 'open' ? (optionId) => vote(s.id, optionId, card) : null),
      el('p', { class: 'survey-foot' },
        s.myVote ? `Hai votato · ${votes(s.totalVotes)} in tutto` : s.status === 'open' ? 'Tocca una risposta per votare. I risultati compaiono dopo.' : votes(s.totalVotes)));
    return card;
  }

  async function vote(surveyId, optionId, card) {
    const wasVoted = Boolean(card.querySelector('.option.mine'));
    card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      const { survey } = await api('POST', `/api/surveys/${surveyId}/vote`, { optionId });
      const next = surveyCard(survey);
      card.replaceWith(next);
      // Mantiene il focus da tastiera sull'opzione appena scelta.
      const idx = survey.options.findIndex((o) => o.id === optionId);
      next.querySelectorAll('.option')[idx]?.focus();
      toast('Voto registrato');
      // Aggiorna solo il contatore "da votare", senza ridisegnare la lista (il focus resta dov'è).
      const count = document.getElementById('open-count');
      if (!wasVoted && Number(count.textContent) > 0) {
        count.textContent = Number(count.textContent) - 1;
        count.classList.toggle('hidden', count.textContent === '0');
      }
    } catch (err) {
      toast(err.message);
      loadSurveys();
    }
  }

  // ---------- feedback ----------
  async function loadFeedback() {
    const box = document.getElementById('my-feedback');
    let feedback;
    try {
      ({ feedback } = await api('GET', '/api/feedback'));
    } catch (err) {
      box.replaceChildren(errorState(`Impossibile caricare i tuoi feedback. ${err.message}`, loadFeedback));
      return;
    }
    if (!feedback.length) {
      box.replaceChildren(emptyState('Ancora niente', 'Quando ci scrivi, qui vedi a che punto siamo e cosa ti rispondiamo.'));
      return;
    }
    box.replaceChildren(...feedback.map((f) => el('article', { class: 'card' },
      el('div', { class: 'card__head' },
        el('h3', {}, f.title),
        el('span', { class: `badge ${f.status}` }, STATUS_LABEL[f.status] || f.status)),
      el('p', { class: 'meta' },
        el('span', {}, CATEGORY_LABEL[f.category] || f.category),
        el('span', {}, fmtDate(f.createdAt)),
        f.anonymous ? el('span', {}, 'anonima') : null),
      el('p', { class: 'desc' }, f.description),
      f.adminReply ? el('div', { class: 'reply' },
        el('p', { class: 'reply__who' }, el('img', { src: '/brand/favicon.svg', alt: '' }), 'Lo staff ti ha risposto'),
        el('p', { class: 'desc' }, f.adminReply)) : null)));
  }

  const form = document.getElementById('feedback-form');
  const errorEl = document.getElementById('feedback-error');
  form.addEventListener('input', () => { errorEl.textContent = ''; });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await api('POST', '/api/feedback', {
        category: fd.get('category'),
        title: fd.get('title'),
        description: fd.get('description'),
        anonymous: fd.get('anonymous') === 'on',
      });
      form.reset();
      form.querySelector('input[name="category"]').checked = true;
      toast('Segnalazione inviata, grazie!');
      loadFeedback();
    } catch (err) {
      errorEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  document.addEventListener('tabchange', (e) => (e.detail === 'surveys' ? loadSurveys() : loadFeedback()));
  await Promise.all([loadSurveys(), loadFeedback()]);
})();
