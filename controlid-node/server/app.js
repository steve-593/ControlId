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
import { CompanyService } from './companies.js';
import { PeopleService, loadDeviceSnapshot, deviceUserToPublic } from './people.js';
import { ScheduleService, loadDeviceSchedules, DAY_KEYS, DEFAULT_SCHEDULE_ID } from './schedules.js';
import { Router, HttpError, readJsonBody, sendJson, errorToResponse, serveStatic, checkBasicAuth } from './http.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/**
 * @param {Object} opts
 * @param {string} opts.dataDir
 * @param {any} [opts.logger]
 * @param {number} [opts.deviceTimeout]
 * @param {{user: string, password: string}} [opts.auth]
 */
export async function createApp({ dataDir, logger, deviceTimeout = 15000, auth } = {}) {
  const deviceStore = new JsonStore(path.join(dataDir, 'devices.json'), { devices: [] });
  const peopleStore = new JsonStore(path.join(dataDir, 'people.json'), { people: [] });
  const scheduleStore = new JsonStore(path.join(dataDir, 'schedules.json'), { schedules: [] });
  const companyStore = new JsonStore(path.join(dataDir, 'companies.json'), { companies: [] });
  await Promise.all([deviceStore.load(), peopleStore.load(), scheduleStore.load(), companyStore.load()]);

  const companies = new CompanyService(companyStore);
  const devices = new DeviceRegistry(deviceStore, { logger, timeout: deviceTimeout, companies });
  const schedules = new ScheduleService(scheduleStore, devices);
  await schedules.ensureDefaults();
  const people = new PeopleService(peopleStore, devices, schedules);
  const router = buildRouter(devices, people, schedules, companies);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (auth?.password && !checkBasicAuth(req, auth.user, auth.password)) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Control iD"' });
        return res.end('Autenticação necessária');
      }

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

  return { server, devices, people, schedules, companies };
}

function buildRouter(devices, people, schedules, companies) {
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
  }));

  r.get('/api/cards/convert', ({ query }) => describeHex(query.get('hex')));

  // ---- Empresas --------------------------------------------------------------
  r.get('/api/companies', () =>
    companies.list().map((c) => ({ ...c, deviceCount: devices.namesOfCompany(c.id).length })),
  );
  r.post('/api/companies', ({ body }) => companies.create(body));
  r.put('/api/companies/:id', ({ params, body }) => companies.update(params.id, body));
  r.delete('/api/companies/:id', async ({ params }) => {
    await companies.remove(params.id, (id) => devices.namesOfCompany(id));
  });
  r.get('/api/companies/:id/devices', ({ params }) => devices.list({ companyId: companies.get(params.id).id }));

  // ---- Equipamentos ----------------------------------------------------------
  // ?companyId=<id> (ou "none" para sem empresa) e ?search=<texto>
  r.get('/api/devices', ({ query }) => {
    const companyId = query.get('companyId') ?? '';
    if (companyId && companyId !== 'none') companies.get(companyId);
    return devices.list({ companyId, search: query.get('search') ?? '' });
  });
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

  r.post('/api/devices/:id/import', ({ params }) => people.importFromDevice(params.id));

  r.get('/api/devices/:id/schedules', ({ params }) => loadDeviceSchedules(devices.client(params.id)));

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
