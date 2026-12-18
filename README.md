<img src="assets/icon.svg" width="64" height="64" alt="">

# form.onionrings.dev

FeedBack OnionRings x UNIMI: sondaggi, moduli e segnalazioni degli studenti della Statale di Milano.

Dashboard per sondaggi e feedback degli studenti, con due aree:

- **Admin** (`/admin`): pubblica sondaggi (Sì/No o risposte personalizzate), li chiude/riapre/elimina e vede i risultati; legge tutti i feedback degli studenti, li filtra per stato e categoria, cambia lo stato e risponde.
- **Moduli** (`/s/<indirizzo>`): moduli a più domande descritti in JSON [SurveyJS](https://surveyjs.io) (libreria MIT, inclusa in `public/vendor/`). Chi apre il link vede solo il modulo, entra con la mail universitaria e può modificare le risposte finché il modulo è aperto. Lo staff vede i risultati in grafico ed esporta il CSV per Excel. I moduli in `forms/*.json` vengono caricati al primo avvio (per esempio `/s/immatricolazione`).
- **Studente** (`/studente`): vota i sondaggi aperti (può cambiare risposta finché il sondaggio è aperto), invia feedback ("cosa non ti piace" + breve descrizione, anche in forma anonima) e vede stato e risposte dello staff.

## Avvio

Serve Node.js ≥ 20.19. Unica dipendenza: [`openid-client`](https://github.com/panva/openid-client) per l'accesso staff con OnionRings.

```bash
npm install
```

```bash
ADMIN_EMAIL=admin@unimi.it ADMIN_PASSWORD='una-password-sicura' npm start
# → http://127.0.0.1:3000
```

Se `ADMIN_PASSWORD` non è impostata, al primo avvio viene generata una password temporanea e stampata nel terminale. Gli studenti entrano con la sola email, senza password: al primo ingresso l'account viene creato in automatico. Lo staff entra con il proprio account [OnionRings](https://auth.onionrings.dev) quando `ONIONRINGS_CLIENT_ID` e `ONIONRINGS_CLIENT_SECRET` sono impostati (OIDC con PKCE, verifica del token a ogni richiesta, logout centrale): possono entrare solo le email elencate in `STAFF_EMAILS`. Senza queste variabili resta il login staff con password.

Da registrare nei Services di OnionRings (sostituisci l'origine con `PUBLIC_URL`):

- Redirect URL: `https://<sito>/auth/callback`
- Allow central sign-out: attivo, con sign-out return URL `https://<sito>/auth/logged-out`

| Variabile | Default | Note |
| --- | --- | --- |
| `PORT` | `3000` | |
| `HOST` | `127.0.0.1` | `0.0.0.0` per esporlo in rete |
| `DATA_FILE` | `data/db.json` | archivio JSON |
| `COOKIE_SECURE` | — | `1` dietro HTTPS |
| `TRUST_PROXY` | — | `1` dietro un reverse proxy fidato: usa X-Forwarded-For per i limiti di frequenza |
| `ALLOWED_EMAIL_DOMAINS` | — | es. `studenti.unimi.it`: limita l'ingresso studenti (e le risposte ai moduli) a questi domini |
| `PUBLIC_URL` | — | origine pubblica, es. `https://form.onionrings.dev`: serve per i link delle anteprime social e per OnionRings |
| `ONIONRINGS_ISSUER` | `https://auth.onionrings.dev/api/auth` | |
| `ONIONRINGS_CLIENT_ID` / `ONIONRINGS_CLIENT_SECRET` | — | credenziali del service OnionRings (solo lato server) |
| `STAFF_EMAILS` | — | email OnionRings abilitate alla dashboard, separate da virgola |
| `ANON_SECRET` | `data/anon.key` | chiave per i feedback anonimi; se non impostata viene generata accanto al db |

I feedback anonimi non salvano l'id dello studente: nel db c'è solo un HMAC derivato da `ANON_SECRET`, che serve allo studente per ritrovare i propri feedback. Tieni la chiave fuori dai backup del db se vuoi che l'anonimato regga anche verso chi ha accesso ai file.

## Agenti (MCP)

Il sito espone un server [MCP](https://modelcontextprotocol.io) su `/mcp` (Streamable HTTP) per far creare moduli e sondaggi a un agente.
Le chiavi si creano nella dashboard staff, scheda **Agenti**: sono personali, si vedono una volta sola e si revocano da lì.
Con OnionRings attivo valgono solo se il proprietario è entrato con OnionRings e la sua email è ancora in `STAFF_EMAILS`.

```bash
claude mcp add --transport http onionrings-form https://form.onionrings.dev/mcp --header "Authorization: Bearer orf_..."
```

Strumenti: `list_forms`, `get_form`, `create_form`, `update_form`, `set_form_status`, `get_form_results` (senza email degli studenti),
`list_polls`, `create_poll`, `set_poll_status`. Nessuno strumento elimina dati.

## Deploy

Per Dokploy (Docker Compose) segui [infra/README.md](infra/README.md).

## Test

```bash
npm test
```
