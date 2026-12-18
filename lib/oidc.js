'use strict';
// Accesso dello staff con OnionRings (https://auth.onionrings.dev), come client OIDC confidenziale.
// Segue la skill "onionrings-auth" del loro repository: authorization code + PKCE S256, state e nonce,
// ID token verificato, UserInfo con lo stesso sub, introspezione del token a ogni richiesta protetta
// (nessuna cache dei risultati positivi) e logout centrale con ritorno su /auth/logged-out.
const oidc = require('openid-client');

const ISSUER = process.env.ONIONRINGS_ISSUER || 'https://auth.onionrings.dev/api/auth';
const CLIENT_ID = process.env.ONIONRINGS_CLIENT_ID || '';
const CLIENT_SECRET = process.env.ONIONRINGS_CLIENT_SECRET || '';
const enabled = Boolean(CLIENT_ID && CLIENT_SECRET);

// Solo queste email (verificate da OnionRings) possono entrare nella dashboard staff.
// L'identità resta (issuer, sub): l'email serve solo come regola di autorizzazione.
const STAFF_EMAILS = (process.env.STAFF_EMAILS || '')
  .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
const isStaffEmail = (email) => STAFF_EMAILS.includes(String(email || '').toLowerCase());

let providerPromise = null;
function provider() {
  if (!providerPromise) {
    const issuer = new URL(ISSUER);
    const localHttp = issuer.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname);
    if (issuer.protocol !== 'https:' && !localHttp) throw new Error("L'issuer OnionRings deve usare HTTPS.");
    providerPromise = oidc.discovery(issuer, CLIENT_ID, undefined, oidc.ClientSecretBasic(CLIENT_SECRET), {
      timeout: 5,
      execute: [oidc.enableNonRepudiationChecks, ...(localHttp ? [oidc.allowInsecureRequests] : [])],
    }).catch((err) => {
      providerPromise = null; // riprova la discovery alla prossima richiesta
      throw err;
    });
  }
  return providerPromise;
}

const callbackUrl = (appUrl) => `${appUrl}/auth/callback`;
const loggedOutUrl = (appUrl) => `${appUrl}/auth/logged-out`;

// Inizio del login: restituisce l'URL del provider e la transazione da legare al browser.
async function startLogin(appUrl) {
  const config = await provider();
  const codeVerifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const url = oidc.buildAuthorizationUrl(config, {
    redirect_uri: callbackUrl(appUrl),
    scope: 'openid profile email',
    code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: 'S256',
    state,
    nonce,
  });
  return { url: url.href, tx: { state, nonce, codeVerifier, expiresAt: Date.now() + 10 * 60 * 1000 } };
}

// Fine del login: scambia il codice, verifica l'ID token e legge il profilo.
async function finishLogin(appUrl, tx, search) {
  const config = await provider();
  const current = new URL(callbackUrl(appUrl) + search);
  const tokens = await oidc.authorizationCodeGrant(config, current, {
    pkceCodeVerifier: tx.codeVerifier,
    expectedState: tx.state,
    expectedNonce: tx.nonce,
    idTokenExpected: true,
  });
  const claims = tokens.claims();
  if (!claims || typeof claims.sub !== 'string' || !claims.sub || typeof claims.sid !== 'string' || !claims.sid) {
    throw new Error('ID token senza sub o sid.');
  }
  if (typeof tokens.id_token !== 'string' || !tokens.id_token) throw new Error('ID token mancante.');
  const profile = await oidc.fetchUserInfo(config, tokens.access_token, claims.sub);
  const ttl = Number.isFinite(tokens.expires_in) && tokens.expires_in > 0 ? tokens.expires_in : 3600;
  return {
    issuer: ISSUER,
    subject: claims.sub,
    sid: claims.sid,
    email: typeof profile.email === 'string' ? profile.email.toLowerCase() : '',
    emailVerified: profile.email_verified === true,
    name: typeof profile.name === 'string' && profile.name.trim() ? profile.name.trim().slice(0, 80) : '',
    accessToken: tokens.access_token,
    idToken: tokens.id_token,
    expiresAt: Date.now() + ttl * 1000,
  };
}

// Verifica online del token legato alla sessione locale. Errori del provider = eccezione (accesso negato).
async function validate(binding) {
  if (!binding || binding.expiresAt <= Date.now()) return false;
  const config = await provider();
  const token = await oidc.tokenIntrospection(config, binding.accessToken);
  if (!token.active || token.client_id !== CLIENT_ID || token.sub !== binding.subject || token.sid !== binding.sid) return false;
  if (typeof token.exp === 'number' && token.exp * 1000 <= Date.now()) return false;
  return true;
}

// URL di logout centrale (RP-initiated) per la sessione di questo browser.
async function logoutUrl(appUrl, binding, state) {
  const config = await provider();
  return oidc.buildEndSessionUrl(config, {
    id_token_hint: binding.idToken,
    post_logout_redirect_uri: loggedOutUrl(appUrl),
    state,
  }).href;
}

module.exports = { enabled, ISSUER, STAFF_EMAILS, isStaffEmail, startLogin, finishLogin, validate, logoutUrl, callbackUrl, loggedOutUrl, randomState: oidc.randomState };
