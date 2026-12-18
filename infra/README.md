# Deploy su Dokploy

Un solo servizio Node (`form`), senza database esterno: i dati stanno in un file JSON
nel volume `form_data`. HTTPS e dominio li gestisce Traefik di Dokploy.

## Configurazione

1. In Dokploy crea un servizio **Docker Compose** collegato a questo repository
   (`OnionRings-dev/form.onionrings.dev`, ramo `main`). Il Compose path è quello
   predefinito, `./docker-compose.yml` nella radice del repository.
2. Nel pannello **Environment** inserisci le variabili di [`.env.example`](.env.example):
   `ONIONRINGS_CLIENT_ID`, `ONIONRINGS_CLIENT_SECRET` e `STAFF_EMAILS` attivano l'accesso staff
   con OnionRings. Finché mancano, lo staff entra con `ADMIN_EMAIL` e `ADMIN_PASSWORD`
   (se la password manca viene generata e scritta una volta nei log del container).
3. Punta il DNS di `form.onionrings.dev` al server Dokploy.
4. In **Domains** aggiungi:
   - Host: `form.onionrings.dev`
   - Service: `form`
   - Container port: `3000`
   - Path: `/`
   - HTTPS attivo con il certificate resolver di Dokploy.
5. Deploy. `GET /health` risponde `{"ok":true}`; Docker usa lo stesso controllo.

## Registrazione su auth.onionrings.dev

Nei **Services** del pannello admin di OnionRings registra un'applicazione web confidenziale:

| Campo | Valore |
| --- | --- |
| Redirect URL | `https://form.onionrings.dev/auth/callback` |
| Allow central sign-out | attivo |
| Sign-out return URL | `https://form.onionrings.dev/auth/logged-out` |
| Back-channel logout URL | vuoto (non serve: ogni richiesta staff verifica il token) |

Se usi un altro dominio, cambia `FORM_DOMAIN` e registra le stesse due URL con quel dominio.

## Dati e aggiornamenti

- Il volume `form_data` (montato su `/data`) contiene `db.json` (utenti, sondaggi,
  segnalazioni, risposte ai moduli) e `anon.key` (chiave dei feedback anonimi).
  Non rimuovere il volume tra un deploy e l'altro e fanne il backup con gli strumenti di Dokploy.
- Le sessioni sono in memoria: a ogni deploy studenti e staff devono rientrare.
- Tieni una sola replica: archivio e limiti di frequenza sono nel processo.
- I moduli in `forms/*.json` vengono caricati una volta sola al primo avvio.
