/**
 * Recepção dos logs enviados pelo equipamento e exibição ao vivo.
 *
 * O receptor é um servidor HTTP separado da interface, que aceita apenas
 * POST /api/notifications/<evento> (o caminho que o monitor do equipamento chama).
 * O conteúdo recebido não é processado: só é guardado em memória (os últimos
 * `limit`) e repassado às telas abertas por Server-Sent Events.
 */

import http from 'node:http';
import { readJsonBody, sendJson } from './http.js';

export const RECEIVER_PATH = 'api/notifications';
const ROUTE = /^\/api\/notifications\/([\w-]{1,64})$/;
const MAX_BODY = 1024 * 1024;

export class EventHub {
  constructor({ limit = 500 } = {}) {
    this.limit = limit;
    this.entries = [];
    this.seq = 0;
    /** @type {Set<import('node:http').ServerResponse>} */
    this.clients = new Set();
  }

  /** Guarda o que chegou, como chegou, e repassa às telas abertas. */
  receive(event, body, source) {
    const entry = { id: ++this.seq, receivedAt: new Date().toISOString(), source: String(source ?? '').replace(/^::ffff:/, ''), event, body };
    this.entries.push(entry);
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
    const text = `id: ${entry.id}\ndata: ${JSON.stringify(entry)}\n\n`;
    for (const res of this.clients) res.write(text);
    return entry;
  }

  list() {
    return this.entries;
  }

  clear() {
    this.entries = [];
    for (const res of this.clients) res.write('event: clear\ndata: {}\n\n');
  }

  /** Conexão Server-Sent Events: manda o que já chegou e depois cada log novo. */
  stream(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    const since = Number(req.headers['last-event-id'] ?? 0);
    const backlog = this.entries.filter((e) => e.id > since);
    res.write(`retry: 3000\n\n${backlog.map((e) => `id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`).join('')}`);
    this.clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      this.clients.delete(res);
    });
  }

  closeAll() {
    for (const res of this.clients) res.end();
    this.clients.clear();
  }
}

/** Servidor que recebe os logs. Qualquer outra rota ou método responde 404. */
function createReceiverServer(hub) {
  return http.createServer(async (req, res) => {
    const m = new URL(req.url, 'http://localhost').pathname.match(ROUTE);
    if (req.method !== 'POST' || !m) {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await readJsonBody(req, MAX_BODY);
      hub.receive(m[1], body, req.socket.remoteAddress);
      sendJson(res, 200, {});
    } catch (err) {
      sendJson(res, err.status ?? 400, { error: err.message });
    }
  });
}

const LISTEN_ERRORS = {
  EADDRINUSE: (p) => `A porta ${p} já está em uso por outro programa. Escolha outra.`,
  EACCES: (p) => `Sem permissão para usar a porta ${p}. Escolha outra (acima de 1024).`,
};

/**
 * Receptor de logs com a porta escolhida na tela (aba Eventos), salva em
 * settings.json. Sem porta definida, nada fica escutando.
 */
export class EventReceiver {
  /**
   * @param {EventHub} hub
   * @param {import('./store.js').JsonStore} settings  { eventsPort: number|null }
   * @param {{host?: string, logger?: any}} [opts]  host: interface de rede (padrão: todas)
   */
  constructor(hub, settings, { host = '0.0.0.0', logger } = {}) {
    this.hub = hub;
    this.settings = settings;
    this.host = host;
    this.logger = logger;
    this.server = null;
    this.port = null;
    this.error = null;
  }

  status() {
    return { port: this.settings.data.eventsPort ?? null, listening: Boolean(this.server), listeningPort: this.port, path: RECEIVER_PATH, error: this.error };
  }

  /** Volta a escutar na porta salva (ao iniciar a aplicação). */
  async restore() {
    const port = this.settings.data.eventsPort;
    if (!port) return this.status();
    try {
      await this.open(port);
    } catch (err) {
      this.error = err.message;
      this.logger?.warn?.(`[logs] ${err.message}`);
    }
    return this.status();
  }

  /**
   * Passa a escutar na porta (null para parar) e salva a escolha.
   * Se a porta nova falhar, a anterior continua valendo.
   */
  async setPort(port) {
    if (port === null) {
      await this.close();
      this.error = null;
      await this.settings.update((d) => { d.eventsPort = null; });
      return this.status();
    }
    if (port !== this.port || !this.server) await this.open(port);
    this.error = null;
    await this.settings.update((d) => { d.eventsPort = port; });
    return this.status();
  }

  async open(port) {
    const server = createReceiverServer(this.hub);
    await new Promise((resolve, reject) => {
      server.once('error', (err) => {
        const msg = LISTEN_ERRORS[err.code]?.(port) ?? `Não foi possível escutar na porta ${port}: ${err.message}`;
        reject(Object.assign(new Error(msg), { status: 409 }));
      });
      server.listen(port, this.host, resolve);
    });
    await this.close();
    this.server = server;
    this.port = server.address().port;
    this.logger?.info?.(`[logs] recebendo logs na porta ${this.port} (POST /${RECEIVER_PATH}/<evento>)`);
  }

  async close() {
    const server = this.server;
    this.server = null;
    this.port = null;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}
