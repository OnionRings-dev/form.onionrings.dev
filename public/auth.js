'use strict';

const enterForm = document.getElementById('enter-form');
const loginForm = document.getElementById('login-form');

const goHome = (user) => location.replace(user.role === 'admin' ? '/admin' : '/studente');

// Se la sessione è già attiva, salta l'ingresso.
api('GET', '/api/me').then(({ user }) => goHome(user)).catch(() => {});

function toggle(showStaff) {
  enterForm.classList.toggle('hidden', showStaff);
  loginForm.classList.toggle('hidden', !showStaff);
  const target = showStaff ? loginForm.querySelector('input:not([disabled]), #login-submit') : enterForm.querySelector('input');
  if (target) target.focus();
}

// Accesso staff: con OnionRings configurato si entra dal provider, altrimenti con password.
let staffLogin = 'password';
api('GET', '/api/meta').then((meta) => {
  staffLogin = meta.staffLogin;
  if (staffLogin !== 'onionrings') return;
  document.getElementById('staff-onion').classList.remove('hidden');
  document.getElementById('staff-password').classList.add('hidden');
  for (const input of document.querySelectorAll('#staff-password input')) input.disabled = true;
  document.getElementById('login-submit').textContent = 'Accedi con OnionRings';
}).catch(() => {});

// Messaggi al ritorno da OnionRings (?staff=...), solo testi nostri.
const STAFF_MESSAGES = {
  non_abilitato: 'Il tuo account OnionRings non è abilitato alla dashboard. Chiedi allo staff di aggiungerti.',
  annullato: 'Accesso annullato.',
  scaduto: 'Il tentativo di accesso è scaduto. Riprova.',
  errore: 'Non è stato possibile completare l\'accesso con OnionRings. Riprova.',
  uscito: 'Sei uscito anche da OnionRings su questo browser.',
  logout_locale: 'Sei uscito da qui, ma OnionRings non ha risposto: la sessione OnionRings potrebbe essere ancora aperta.',
};
const staffParam = new URLSearchParams(location.search).get('staff');
if (STAFF_MESSAGES[staffParam]) {
  if (staffParam !== 'uscito') toggle(true);
  document.getElementById(staffParam === 'uscito' ? 'enter-error' : 'login-error').textContent = STAFF_MESSAGES[staffParam];
  history.replaceState(null, '', '/');
}
document.getElementById('to-staff').addEventListener('click', () => toggle(true));
document.getElementById('to-enter').addEventListener('click', () => toggle(false));

function bind(form, url, errorId) {
  const errorEl = document.getElementById(errorId);
  form.addEventListener('input', () => { errorEl.textContent = ''; });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      if (form === loginForm && staffLogin === 'onionrings') {
        const { url: destination } = await api('POST', '/api/auth/onionrings', {});
        location.assign(destination);
        return;
      }
      const { user } = await api('POST', url, Object.fromEntries(new FormData(form)));
      goHome(user);
    } catch (err) {
      errorEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
}
bind(enterForm, '/api/enter', 'enter-error');
bind(loginForm, '/api/login', 'login-error');
