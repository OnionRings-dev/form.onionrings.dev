'use strict';
// Server MCP minimale (Model Context Protocol, trasporto Streamable HTTP senza stato).
// Ogni POST /mcp contiene un messaggio JSON-RPC 2.0 e riceve la risposta come application/json.
// Niente sessioni né stream SSE: gli strumenti sono richieste brevi e indipendenti.

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'onionrings-form', title: 'OnionRings x UNIMI · moduli e sondaggi', version: '1.0.0' };

const INSTRUCTIONS = `Strumenti per lo staff di OnionRings x UNIMI (form.onionrings.dev).
- "Moduli": questionari a più domande nel formato JSON di SurveyJS, pubblicati su /s/<indirizzo>. Gli studenti rispondono con la mail universitaria.
- "Sondaggi rapidi": una sola domanda con 2-10 risposte (Sì/No se non indicate), votati dagli studenti nella loro area.
Prima di creare un modulo chiedi conferma all'utente su domande e risposte. Dopo la creazione restituisci il link pubblico.`;

class ToolError extends Error {}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

// tools: [{ name, title, description, inputSchema, annotations, handler(args, ctx) }]
function createMcp(tools) {
  const byName = new Map(tools.map((t) => [t.name, t]));

  async function handleMessage(msg, ctx) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg && msg.id, -32600, 'Richiesta JSON-RPC non valida.');
    const isNotification = msg.id === undefined;
    if (isNotification) return null; // notifications/initialized, cancellazioni: nessuna risposta
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize': {
        const requested = msg.params && msg.params.protocolVersion;
        return reply({
          protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({
          tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })),
        });
      case 'tools/call': {
        const params = msg.params || {};
        const tool = byName.get(params.name);
        if (!tool) return rpcError(msg.id, -32602, `Strumento sconosciuto: ${params.name}`);
        const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
        try {
          const result = await tool.handler(args, ctx);
          return reply({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result });
        } catch (err) {
          // Errori di validazione: l'agente li legge e corregge la richiesta.
          if (err instanceof ToolError || err.expose) return reply({ content: [{ type: 'text', text: err.message }], isError: true });
          throw err;
        }
      }
      default:
        return rpcError(msg.id, -32601, `Metodo non supportato: ${msg.method}`);
    }
  }

  // body: oggetto o array (batch) già letto dal server HTTP.
  async function handle(body, ctx) {
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handleMessage(m, ctx)))).filter(Boolean);
      return out.length ? out : null;
    }
    return handleMessage(body, ctx);
  }

  return { handle };
}

module.exports = { createMcp, ToolError, SUPPORTED_VERSIONS };
