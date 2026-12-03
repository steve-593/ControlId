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

/**
 * Servidor que recebe os logs. Qualquer outra rota ou método responde 404.
 * @param {EventHub} hub
 */
export function createReceiver(hub) {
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
