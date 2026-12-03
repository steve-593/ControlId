/**
 * Servidor web: API REST + interface (pasta public/).
 */

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CARD_FORMATS,
  CARD_FORMAT_EXAMPLES,
  HEX_INTERPRETATIONS,
  describeHex,
  cardInputToValue,
  describeCardValue,
  OnDuplicate,
} from '../src/index.js';
import { JsonStore } from './store.js';
import { DeviceRegistry } from './devices.js';
import { PeopleService, loadDeviceSnapshot, deviceUserToPublic } from './people.js';
import { loadSystemInfo } from './system.js';
import { EventHub, EventReceiver } from './events.js';
import { loadMonitorConfig, applyMonitorConfig, MONITOR_EVENTS, DEFAULT_PATH } from './monitor.js';
import { ScheduleService, loadDeviceSchedules, DAY_KEYS, DEFAULT_SCHEDULE_ID } from './schedules.js';
import { Router, HttpError, readJsonBody, sendJson, errorToResponse, serveStatic, checkBasicAuth } from './http.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/**
 * @param {Object} opts
 * @param {string} opts.dataDir
 * @param {any} [opts.logger]
 * @param {number} [opts.deviceTimeout]
 * @param {{user: string, password: string}} [opts.auth]
 * @param {string} [opts.eventsHost='0.0.0.0']  interface de rede do receptor de logs
 */
export async function createApp({ dataDir, logger, deviceTimeout = 15000, auth, eventsHost } = {}) {
  const deviceStore = new JsonStore(path.join(dataDir, 'devices.json'), { devices: [] });
  const peopleStore = new JsonStore(path.join(dataDir, 'people.json'), { people: [] });
  const scheduleStore = new JsonStore(path.join(dataDir, 'schedules.json'), { schedules: [] });
  const settingsStore = new JsonStore(path.join(dataDir, 'settings.json'), { eventsPort: null });
  await Promise.all([deviceStore.load(), peopleStore.load(), scheduleStore.load(), settingsStore.load()]);

  const devices = new DeviceRegistry(deviceStore, { logger, timeout: deviceTimeout });
  const schedules = new ScheduleService(scheduleStore, devices);
  await schedules.ensureDefaults();
  const people = new PeopleService(peopleStore, devices, schedules);
  const events = new EventHub();
  const receiver = new EventReceiver(events, settingsStore, { host: eventsHost, logger });
  let server;
  const router = buildRouter(devices, people, schedules, events, receiver, () => server?.address()?.port);

  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (auth?.password && !checkBasicAuth(req, auth.user, auth.password)) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Control iD"' });
        return res.end('Autenticação necessária');
      }

      if (req.method === 'GET' && url.pathname === '/api/events/stream') return events.stream(req, res);

      if (url.pathname.startsWith('/api/')) {
        const m = router.match(req.method, url.pathname);
        if (!m) throw new HttpError(404, 'Rota não encontrada');
        if (m.methodNotAllowed) throw new HttpError(405, 'Método não permitido');
        const body = ['POST', 'PUT'].includes(req.method) ? await readJsonBody(req) : {};
        const result = await m.handler({ params: m.params, query: url.searchParams, body });
        return sendJson(res, 200, result ?? { ok: true });
      }

      if (req.method === 'GET' && (await serveStatic(res, PUBLIC_DIR, url.pathname))) return;
      res.writeHead(404).end('Não encontrado');
    } catch (err) {
      const [status, body] = errorToResponse(err);
      if (status >= 500) logger?.error?.(`[web] ${req.method} ${url.pathname}: ${err.stack ?? err}`);
      sendJson(res, status, body);
    }
  });

  return { server, receiver, devices, people, schedules, events };
}

function buildRouter(devices, people, schedules, events, receiver, interfacePort) {
  const r = new Router();
  const list = (v) => (Array.isArray(v) ? v.map(String) : []);
  const requireList = (v, what) => {
    const l = list(v);
    if (!l.length) throw new HttpError(400, `Selecione ao menos um ${what}`);
    return l;
  };

  // ---- Configuração / utilitários -------------------------------------------
  r.get('/api/config', () => ({
    cardFormats: CARD_FORMATS,
    cardFormatExamples: CARD_FORMAT_EXAMPLES,
    hexInterpretations: HEX_INTERPRETATIONS,
    onDuplicate: Object.values(OnDuplicate),
    dayKeys: DAY_KEYS,
    defaultScheduleId: DEFAULT_SCHEDULE_ID,
    monitorEvents: MONITOR_EVENTS,
    monitorDefaultPath: DEFAULT_PATH,
  }));

  r.get('/api/cards/convert', ({ query }) => describeHex(query.get('hex')));

  // ---- Equipamentos ----------------------------------------------------------
  r.get('/api/devices', () => devices.list());
  r.post('/api/devices', ({ body }) => devices.create(body));
  r.put('/api/devices/:id', ({ params, body }) => devices.update(params.id, body));
  r.delete('/api/devices/:id', async ({ params }) => {
    await devices.remove(params.id);
  });

  r.post('/api/devices/:id/login', ({ params }) => devices.login(params.id));
  r.post('/api/devices/:id/logout', ({ params }) => devices.logout(params.id));
  r.get('/api/devices/:id/status', ({ params }) => devices.status(params.id));

  r.get('/api/devices/:id/users', async ({ params, query }) => {
    const snapshot = await loadDeviceSnapshot(devices.client(params.id));
    const search = (query.get('search') ?? '').trim().toLowerCase();
    const users = snapshot.users
      .map(deviceUserToPublic)
      .filter((u) => !search || u.name.toLowerCase().includes(search) || u.registration.includes(search) ||
        u.cards.some((c) => c.hex.includes(search.toUpperCase()) || c.value === search || c.wiegand === search))
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    return { total: snapshot.users.length, users };
  });

  r.delete('/api/devices/:id/users/:userId', async ({ params }) => {
    const changes = await devices.client(params.id).deleteUser(params.userId);
    return { removed: changes > 0 };
  });

  r.get('/api/devices/:id/card-owner', async ({ params, query }) => {
    const { value } = cardInputToValue(query.get('number') ?? query.get('hex'), query.get('format') ?? 'raw');
    const owner = await devices.client(params.id).findCardOwner(value);
    return { card: describeCardValue(value), owner };
  });

  r.post('/api/devices/:id/open-door', async ({ params, body }) => {
    await devices.client(params.id).openDoor(Number(body.door ?? 1));
  });

  r.get('/api/devices/:id/system', ({ params }) => loadSystemInfo(devices.client(params.id)));

  // ---- Eventos (monitor) -----------------------------------------------------
  r.get('/api/devices/:id/monitor', ({ params }) => loadMonitorConfig(devices.client(params.id)));
  r.get('/api/events', () => ({ events: events.list() }));
  r.delete('/api/events', () => events.clear());
  r.get('/api/events/listener', () => receiver.status());
  r.put('/api/events/listener', async ({ body }) => {
    const raw = String(body.port ?? '').trim();
    if (!raw) return receiver.setPort(null);
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) throw new HttpError(400, 'Porta inválida: use um número entre 1 e 65535');
    if (Number(raw) === interfacePort()) throw new HttpError(400, `A porta ${raw} é a da própria interface. Escolha outra.`);
    try {
      return await receiver.setPort(Number(raw));
    } catch (err) {
      throw new HttpError(err.status ?? 500, err.message);
    }
  });
  r.post('/api/monitor', ({ body }) => applyMonitorConfig(devices, requireList(body.deviceIds, 'equipamento'), body));

  r.post('/api/devices/:id/import', ({ params }) => people.importFromDevice(params.id));

  r.get('/api/devices/:id/schedules', ({ params }) => loadDeviceSchedules(devices.client(params.id)));
  r.get('/api/devices/:id/schedules/consult', ({ params }) => schedules.consultDevice(params.id));
  r.post('/api/devices/:id/schedules/import', ({ params, body }) => schedules.importFromDevice(params.id, list(body.zoneIds)));

  // ---- Horários --------------------------------------------------------------
  r.get('/api/schedules', () => schedules.list());
  r.post('/api/schedules', ({ body }) => schedules.save(body));
  r.put('/api/schedules/:id', ({ params, body }) => schedules.save(body, params.id));
  r.delete('/api/schedules/:id', async ({ params }) => {
    await schedules.remove(params.id, (id) => people.usingSchedule(id));
  });
  r.post('/api/schedules/sync', async ({ body }) => ({
    results: await schedules.sync(requireList(body.scheduleIds, 'horário'), requireList(body.deviceIds, 'equipamento')),
  }));

  // ---- Pessoas (cadastro local) ----------------------------------------------
  r.get('/api/people', () => people.list());
  r.post('/api/people', ({ body }) => people.save(body));
  r.put('/api/people/:registration', ({ params, body }) => people.save(body, params.registration));
  r.delete('/api/people/:registration', async ({ params }) => {
    await people.remove(params.registration);
  });

  // ---- Sincronização ---------------------------------------------------------
  r.post('/api/sync', async ({ body }) => ({
    results: await people.sync(requireList(body.registrations, 'usuário'), requireList(body.deviceIds, 'equipamento'), {
      onDuplicate: body.onDuplicate ?? OnDuplicate.REPORT,
      prune: body.prune !== false,
    }),
  }));

  r.post('/api/unsync', async ({ body }) => ({
    results: await people.unsync(requireList(body.registrations, 'usuário'), requireList(body.deviceIds, 'equipamento')),
  }));

  return r;
}
