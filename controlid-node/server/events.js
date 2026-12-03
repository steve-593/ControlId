/**
 * Recepção dos eventos do monitor e transmissão ao vivo para a interface.
 *
 * O equipamento faz POST em http://<servidor>:<porta>/api/notifications/<evento>
 * (documentação "Introdução ao Monitor"). Cada notificação vira uma ou mais
 * entradas, guardadas em memória (as últimas `limit`) e enviadas às telas
 * abertas por Server-Sent Events (GET /api/events/stream).
 */

import os from 'node:os';

/** Valores do campo `event` de access_logs (documentação: Lista de Objetos). */
export const ACCESS_EVENTS = Object.freeze({
  1: 'Equipamento inválido',
  2: 'Parâmetros de identificação inválidos',
  3: 'Não identificado',
  4: 'Identificação pendente',
  5: 'Tempo de identificação esgotado',
  6: 'Acesso negado',
  7: 'Acesso concedido',
  8: 'Acesso pendente',
  9: 'Usuário não é administrador',
  10: 'Acesso não identificado (aberto pela API)',
  11: 'Acesso por botoeira',
  12: 'Acesso pela interface web',
  13: 'Desistência de entrada',
  14: 'Sem resposta',
  15: 'Acesso pela interfonia',
  16: 'Acesso via OSDP',
  17: 'Acesso negado por intertravamento',
  18: 'Liberação pelo lado oposto',
});

/** Nível de cada código de access_logs, para a cor na tela. */
const ACCESS_LEVEL = { 6: 'error', 17: 'error', 1: 'error', 2: 'error', 3: 'warn', 5: 'warn', 13: 'warn', 14: 'warn', 7: 'ok', 11: 'ok', 12: 'ok', 15: 'ok', 16: 'ok', 18: 'ok', 10: 'ok' };

const DOOR_EVENT = { 1: 'aberta', 2: 'fechada', 3: 'desistência' };
const BIG_STRING = 2048;

/** Troca textos grandes (fotos e templates em base64) por um resumo. */
function shrink(value) {
  if (typeof value === 'string') return value.length > BIG_STRING ? `<${value.length} caracteres>` : value;
  if (Array.isArray(value)) return value.map(shrink);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shrink(v)]));
  return value;
}

const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
const unixToIso = (t) => (num(t) ? new Date(num(t) * 1000).toISOString() : null);
const normalizeIp = (ip) => String(ip ?? '').replace(/^::ffff:/, '');

/**
 * Converte uma notificação em entradas para a tela.
 * @returns {{kind: string, level: string, title: string, details: object, time: string|null}[]}
 */
export function describeNotification(event, body = {}) {
  const time = unixToIso(body.time);
  switch (event) {
    case 'dao':
      return (body.object_changes ?? []).map((c) => {
        const v = c.values ?? {};
        if (c.object === 'access_logs' && c.type === 'inserted') {
          const code = num(v.event);
          return {
            kind: 'access',
            level: ACCESS_LEVEL[code] ?? 'info',
            title: ACCESS_EVENTS[code] ?? `Evento ${v.event}`,
            time: unixToIso(v.time),
            details: {
              logId: v.id ?? null,
              event: code,
              userId: num(v.user_id) || null,
              portalId: num(v.portal_id) || null,
              cardValue: num(v.card_value) ? String(v.card_value) : null,
              qrcode: v.qrcode_value || null,
              pin: v.pin_value ? true : null,
              uhfTag: v.uhf_tag || null,
              confidence: num(v.confidence),
            },
          };
        }
        return { kind: 'change', level: 'info', title: `${c.object}: ${c.type}`, time: unixToIso(v.time), details: shrink(v) };
      });
    case 'door':
    case 'secbox': {
      const d = body[event] ?? {};
      const state = d.give_up ? 'desistência' : DOOR_EVENT[num(body.event?.type)] ?? (d.open ? 'aberta' : 'fechada');
      const label = event === 'door' ? `Porta ${d.id ?? ''}` : `SecBox ${d.id ?? ''}`;
      return [{ kind: event, level: 'info', title: `${label.trim()} ${state}`, time, details: shrink(body) }];
    }
    case 'catra_event': {
      const names = { EVENT_TURN_LEFT: 'Giro para a esquerda', EVENT_TURN_RIGHT: 'Giro para a direita', EVENT_GIVE_UP: 'Desistência' };
      const n = body.event?.name;
      return [{ kind: 'catra', level: 'info', title: `Catraca: ${names[n] ?? n ?? 'evento'}`, time, details: shrink(body) }];
    }
    case 'operation_mode': {
      const m = body.operation_mode ?? {};
      return [{ kind: 'mode', level: 'info', title: `Modo de operação: ${m.mode_name ?? m.mode ?? '?'}`, time: unixToIso(m.time) ?? time, details: shrink(body) }];
    }
    case 'device_is_alive':
      return [{ kind: 'alive', level: 'muted', title: `Sinal de vida (${body.access_logs ?? 0} logs no equipamento)`, time, details: shrink(body) }];
    default: {
      const who = body.user_id ? ` · usuário ${body.user_id}` : '';
      return [{ kind: event, level: 'info', title: `${event}${who}`, time, details: shrink(body) }];
    }
  }
}

export class EventHub {
  /**
   * @param {import('./devices.js').DeviceRegistry} devices
   * @param {{limit?: number, logger?: any}} [opts]
   */
  constructor(devices, { limit = 500, logger } = {}) {
    this.devices = devices;
    this.limit = limit;
    this.logger = logger;
    this.entries = [];
    this.seq = 0;
    /** @type {Set<import('node:http').ServerResponse>} */
    this.clients = new Set();
    /** nomes de usuário já consultados: "<deviceId>:<userId>" -> nome */
    this.userNames = new Map();
    this.pending = new Set();
    this.queue = Promise.resolve();
    /** equipamento -> hora da última falha na consulta do nome (evita esperar o timeout a cada evento) */
    this.lookupFailedAt = new Map();
  }

  /** Equipamento cadastrado com o mesmo IP/host de quem enviou. */
  deviceFor(remoteAddress) {
    const ip = normalizeIp(remoteAddress);
    return this.devices.list().find((d) => {
      try {
        const h = String(d.host).trim();
        return new URL(/^https?:\/\//i.test(h) ? h : `http://${h}`).hostname.replace(/^\[|\]$/g, '') === ip;
      } catch {
        return false;
      }
    }) ?? null;
  }

  /**
   * Registra uma notificação do equipamento. Responde na hora; o nome do usuário
   * dos logs de acesso é buscado depois, antes de publicar.
   */
  receive(event, body, remoteAddress) {
    const device = this.deviceFor(remoteAddress);
    const receivedAt = new Date().toISOString();
    const entries = describeNotification(event, body ?? {}).map((e) => ({
      ...e,
      id: ++this.seq,
      event,
      receivedAt,
      source: normalizeIp(remoteAddress),
      deviceId: device?.id ?? null,
      deviceName: device?.name ?? null,
      deviceSerialId: body?.device_id != null ? String(body.device_id) : null,
    }));
    const enriched = this.enrich(entries).catch((err) => this.logger?.warn?.(`[eventos] nome do usuário: ${err.message}`));
    // publica na ordem de chegada, mesmo que a busca do nome de um evento demore mais
    const job = (this.queue = this.queue.then(() => enriched).then(() => this.publish(entries)));
    this.pending.add(job);
    job.finally(() => this.pending.delete(job));
    return entries.length;
  }

  /** Espera as notificações em andamento (usado nos testes). */
  async idle() {
    await Promise.all([...this.pending]);
  }

  async enrich(entries) {
    for (const e of entries) {
      if (e.kind !== 'access' || !e.deviceId || !e.details.userId) continue;
      const key = `${e.deviceId}:${e.details.userId}`;
      if ((this.lookupFailedAt.get(e.deviceId) ?? 0) > Date.now() - 60000) continue; // equipamento não respondeu há pouco
      if (!this.userNames.has(key)) {
        let user;
        try {
          user = await this.devices.client(e.deviceId).findUserById(e.details.userId);
        } catch {
          this.lookupFailedAt.set(e.deviceId, Date.now());
          continue;
        }
        this.userNames.set(key, user ? { name: user.name ?? '', registration: user.registration ?? '' } : null);
      }
      const u = this.userNames.get(key);
      if (u) Object.assign(e.details, { userName: u.name, registration: u.registration });
    }
  }

  publish(entries) {
    if (!entries.length) return;
    this.entries.push(...entries);
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
    const text = entries.map((e) => `id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    for (const res of this.clients) res.write(text);
  }

  list() {
    return this.entries;
  }

  clear() {
    this.entries = [];
    for (const res of this.clients) res.write('event: clear\ndata: {}\n\n');
  }

  /** Conexão Server-Sent Events: manda o histórico e depois cada evento novo. */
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
 * Endereços em que o equipamento pode alcançar este servidor.
 * @param {import('node:net').AddressInfo|string|null} address  server.address()
 */
export function receiverInfo(address) {
  const port = typeof address === 'object' && address ? address.port : null;
  const bound = typeof address === 'object' && address ? address.address : null;
  const loopbackOnly = bound === '127.0.0.1' || bound === '::1';
  const addresses = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
  const ips = loopbackOnly ? [] : bound && bound !== '0.0.0.0' && bound !== '::' ? [bound] : addresses;
  return { port, path: 'api/notifications', bound, loopbackOnly, addresses: ips };
}
