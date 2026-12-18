'use strict';
// Pagina pubblica di un modulo (/s/<slug>): il modello JSON lo disegna SurveyJS,
// l'ingresso è con la sola email, le risposte si salvano sul nostro server.

(async () => {
  const slug = decodeURIComponent(location.pathname.split('/')[2] || '');
  const stage = document.getElementById('stage');
  const opts = { redirectOn401: false };

  let state;
  try {
    state = await api('GET', `/api/forms/${encodeURIComponent(slug)}/public`, undefined, opts);
  } catch (err) {
    stage.replaceChildren(err.status === 404
      ? emptyState('Questo modulo non esiste', 'Controlla il link che ti hanno mandato.')
      : errorState(`Impossibile caricare il modulo. ${err.message}`, () => location.reload()));
    return;
  }
  const { form } = state;
  let { user, myResponse } = state;
  const questionCount = countQuestions(form.model);
  document.getElementById('form-kicker').textContent = `Modulo · ${questionCount} ${questionCount === 1 ? 'domanda' : 'domande'} · ${Math.max(1, Math.round(questionCount / 3))} minuti`;

  function showUser() {
    if (!user) return;
    document.getElementById('who').classList.remove('hidden');
    document.getElementById('user-name').textContent = user.name;
    document.getElementById('avatar').textContent = initials(user.name);
  }
  showUser();

  if (form.status !== 'open') {
    stage.replaceChildren(emptyState('Il modulo è chiuso', 'Non accetta più risposte. Grazie a chi ha partecipato!'));
    return;
  }

  // Domini email ammessi (dal server, variabile ALLOWED_EMAIL_DOMAINS). Vuoto: qualsiasi email.
  const domains = state.emailDomains || [];
  const domainText = domains.map((d) => `@${d}`).join(' o ');
  const isUniEmail = (email) => !domains.length || domains.includes(String(email).trim().toLowerCase().split('@').pop());

  if (!user || (user.role === 'student' && !isUniEmail(user.email))) gate();
  else if (myResponse && user.role === 'student') done(false);
  else renderSurvey();

  // ---------- ingresso con email ----------
  function gate(message) {
    const input = el('input', {
      id: 'gate-email', type: 'email', name: 'email', autocomplete: 'email', inputmode: 'email',
      placeholder: `nome.cognome@${domains[0] || 'studenti.unimi.it'}`, required: true,
    });
    const error = el('p', { class: 'error', role: 'alert' }, message || '');
    const button = el('button', { class: 'primary', type: 'submit' }, 'Inizia', icon('send'));
    const f = el('form', { class: 'stack', novalidate: true },
      el('label', { for: 'gate-email' }, 'La tua email universitaria'),
      el('div', { class: 'enter__field' }, input, button),
      error);
    input.addEventListener('input', () => { error.textContent = ''; });
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!input.value.trim()) {
        error.textContent = 'Scrivi la tua email universitaria per iniziare.';
        input.focus();
        return;
      }
      if (!isUniEmail(input.value)) {
        error.textContent = `Usa la tua email universitaria, quella che finisce con ${domainText}.`;
        input.focus();
        return;
      }
      button.disabled = true;
      try {
        ({ user } = await api('POST', '/api/enter', { email: input.value }, opts));
        const fresh = await api('GET', `/api/forms/${encodeURIComponent(slug)}/public`, undefined, opts);
        myResponse = fresh.myResponse;
        showUser();
        if (myResponse) done(false);
        else renderSurvey();
      } catch (err) {
        error.textContent = err.message;
        button.disabled = false;
        input.focus();
      }
    });
    stage.replaceChildren(el('div', { class: 'card gate', 'data-enter': true },
      el('h2', {}, 'Entra con la mail universitaria'),
      el('p', { class: 'muted' }, `${domains.length ? `Quella che finisce con ${domainText}. ` : ''}Niente password: serve solo a evitare risposte doppie, e potrai cambiare le risposte quando vuoi.`),
      f));
  }

  // ---------- modulo SurveyJS ----------
  function renderSurvey() {
    const survey = new Survey.Model(form.model);
    survey.locale = 'it';
    survey.showTitle = false; // titolo e descrizione sono già nell'intestazione della pagina
    survey.showCompletedPage = false;
    if (myResponse) survey.data = myResponse.data;
    const isStaff = user.role !== 'student';
    if (isStaff) survey.mode = 'display';

    const error = el('p', { class: 'error form-error', role: 'alert' });
    let saved = false;
    let busy = false;
    survey.onValueChanged.add(() => { error.textContent = ''; });
    survey.onCompleting.add((sender, options) => {
      if (saved) return;
      options.allow = false;
      if (busy) return;
      busy = true;
      error.textContent = 'Invio in corso…';
      api('PUT', `/api/forms/${encodeURIComponent(slug)}/response`, { data: sender.data }, opts)
        .then((r) => {
          myResponse = r.myResponse;
          saved = true;
          sender.doComplete();
        })
        .catch((err) => {
          if (err.status === 401 || err.status === 403) {
            // Sessione scaduta: si rientra con l'email, le risposte restano in memoria nella pagina.
            user = null;
            myResponse = { data: sender.data };
            gate(err.status === 403 ? err.message : 'La sessione è scaduta: inserisci di nuovo la tua email, le risposte sono ancora qui.');
            return;
          }
          error.textContent = err.message;
        })
        .finally(() => { busy = false; });
    });
    survey.onComplete.add(() => done(true));

    const host = el('div', { class: 'survey-host' });
    const card = el('div', { class: 'card form-card', 'data-enter': true },
      isStaff ? el('p', { class: 'staff-note' }, 'Sei nello staff: questa è un\'anteprima, le risposte non si inviano.') : null,
      host,
      error);
    stage.replaceChildren(card);
    SurveyUI.renderSurvey(survey, host);
  }

  // ---------- grazie ----------
  function done(justSent) {
    const first = user.name.split(' ')[0];
    const when = myResponse && myResponse.updatedAt ? ` il ${fmtDate(myResponse.updatedAt)}` : '';
    const edit = el('button', { type: 'button', onclick: renderSurvey }, 'Modifica le risposte');
    stage.replaceChildren(el('div', { class: 'card done', 'data-enter': true },
      el('img', { src: '/brand/mascotte-bg.svg', alt: '', width: '120', height: '120', class: justSent ? 'mascot-bob' : null }),
      el('h2', {}, justSent ? `Grazie, ${first}!` : `Hai già risposto, ${first}.`),
      el('p', { class: 'muted' }, justSent
        ? 'Abbiamo ricevuto le tue risposte. Puoi modificarle finché il modulo resta aperto.'
        : `Abbiamo le tue risposte${when}. Puoi cambiarle finché il modulo resta aperto.`),
      el('div', { class: 'row' }, edit)));
    if (justSent) window.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }


  function countQuestions(model) {
    let n = 0;
    const walk = (els) => (els || []).forEach((e) => (e.type === 'panel' ? walk(e.elements) : n++));
    walk(model.elements);
    (model.pages || []).forEach((p) => walk(p.elements));
    return n;
  }
})();
