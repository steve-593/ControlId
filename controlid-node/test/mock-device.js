/**
 * Simulador mínimo de um equipamento Control iD para testes, sem hardware.
 * Implementa login/logout/sessão, CRUD de objetos com unicidade de `value`
 * e user_set_image com detecção de rosto duplicado (code 3).
 *
 * `duplicateErrorFormat` permite simular formatos de erro diferentes, já que a
 * documentação não define qual o firmware devolve.
 */
import http from 'node:http';
import { parse, stringify, sameInt } from '../src/json.js';

export const DUPLICATE_FORMATS = {
  cardValueUnique: [400, { error: 'Card value UNIQUE' }],
  sqlite: [400, { error: 'UNIQUE constraint failed: cards.value' }],
  plain500: [500, 'Internal Server Error'],
  errorObject200: [200, { error: { code: 12, message: 'constraint' } }],
  errorsArray: [400, { errors: [{ code: 3, message: 'x' }] }],
};

export function startMockDevice({ login = 'admin', password = 'admin', duplicateErrorFormat = 'cardValueUnique' } = {}) {
  const sessions = new Set();
  const db = {
    users: [], cards: [], qrcodes: [], uhf_tags: [], pins: [],
    time_zones: [], time_spans: [], access_rules: [], access_rule_time_zones: [], user_access_rules: [],
    portals: [{ id: 1, name: 'Porta 1' }], portal_access_rules: [],
  };
  const faces = new Map(); // conteúdo da imagem -> user_id
  const seq = Object.fromEntries(Object.keys(db).map((k) => [k, 0]));
  seq.portals = 1;
  // tabelas de vínculo não têm id
  const LINK_TABLES = new Set(['access_rule_time_zones', 'user_access_rules', 'portal_access_rules']);
  // failNext: [{ object, times, error }] faz create_objects do objeto falhar `times` vezes
  const state = { duplicateErrorFormat, calls: [], failNext: [] };
  // configurações (get/set_configuration); valores sempre string, como no equipamento
  const config = { monitor: { hostname: '', port: '', path: 'api/notifications', request_timeout: '5000', alive_interval: '30000', enable_photo_upload: '0', inform_access_event_id: '0' } };
  state.config = config;
  // parâmetros que este "firmware" não conhece (simula modelos antigos)
  state.unknownConfig = new Set();
  const FK_ERROR = { error: 'constraint failed: foreign key constraint failed' };
  // chaves estrangeiras das tabelas de vínculo
  const FOREIGN_KEYS = {
    user_access_rules: { user_id: 'users', access_rule_id: 'access_rules' },
    access_rule_time_zones: { access_rule_id: 'access_rules', time_zone_id: 'time_zones' },
    portal_access_rules: { portal_id: 'portals', access_rule_id: 'access_rules' },
    time_spans: { time_zone_id: 'time_zones' },
  };

  const matches = (row, where = {}) =>
    Object.entries(where).every(([k, v]) => (typeof v === 'object' && v !== null && !(typeof v === 'bigint') ? true : sameInt(row[k], v) || row[k] === v));

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const ep = url.pathname.slice(1);
    state.calls.push(ep);

    const send = (code, body) => {
      res.writeHead(code, { 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json' });
      res.end(typeof body === 'string' ? body : stringify(body));
    };

    if (ep === 'login.fcgi') {
      const b = parse(raw.toString());
      if (b.login !== login || b.password !== password) return send(401, { error: 'Invalid login or password' });
      const s = Math.random().toString(36).slice(2);
      sessions.add(s);
      return send(200, { session: s });
    }
    if (ep === 'session_is_valid.fcgi') return send(200, { session_is_valid: sessions.has(url.searchParams.get('session')) });
    if (!sessions.has(url.searchParams.get('session'))) return send(401, { error: 'Invalid session' });
    if (ep === 'logout.fcgi') {
      sessions.delete(url.searchParams.get('session'));
      return send(200, {});
    }

    if (ep === 'user_set_image.fcgi') {
      const userId = Number(url.searchParams.get('user_id'));
      const match = url.searchParams.get('match') === '1';
      const key = raw.toString('base64');
      if (raw.length < 4) return send(200, { success: false, errors: [{ code: 2, message: 'Face not detected' }] });
      const owner = faces.get(key);
      if (match && owner !== undefined && owner !== userId) {
        return send(200, { user_id: userId, success: false, errors: [{ code: 3, message: 'Face exists', info: { match_user_id: owner, match_score: 9000 } }] });
      }
      faces.set(key, userId);
      return send(200, { user_id: userId, success: true, scores: {} });
    }
    if (ep === 'user_destroy_image.fcgi') return send(200, {});
    if (ep === 'execute_actions.fcgi') return send(200, {});
    if (ep === 'get_configuration.fcgi' || ep === 'set_configuration.fcgi') {
      const b = parse(raw.toString() || '{}');
      const out = {};
      for (const [section, params] of Object.entries(b)) {
        if (!config[section]) return send(400, { error: `Invalid section ${section}` });
        const names = ep === 'get_configuration.fcgi' ? params : Object.keys(params);
        const unknown = names.find((n) => !(n in config[section]) || state.unknownConfig.has(n));
        if (unknown) return send(400, { error: `Invalid parameter ${unknown}` });
        if (ep === 'set_configuration.fcgi') {
          for (const [k, v] of Object.entries(params)) {
            if (typeof v !== 'string') return send(400, { error: `Parameter ${k} must be a string` });
            config[section][k] = v;
          }
        } else {
          out[section] = Object.fromEntries(params.map((n) => [n, config[section][n]]));
        }
      }
      return send(200, out);
    }
    if (ep === 'system_information.fcgi') {
      return send(200, {
        uptime: { days: 1, hours: 2, minutes: 3, seconds: 4 },
        time: Math.floor(Date.now() / 1000),
        memory: { disk: { free: 600000000, total: 1000000000 }, ram: { free: 200000000, total: 500000000 } },
        license: { available: true, timeout: 0 },
        version: '9.9.9',
        online: true,
        serial: 'XX0000/000000',
        device_id: 123456789,
        network: { mac: '00:00:5E:00:53:01', ip: '192.0.2.10', netmask: '255.255.255.0', gateway: '192.0.2.1', web_server_port: 80, ssl_enabled: false },
      });
    }

    const b = parse(raw.toString() || '{}');
    const table = db[b.object];
    if (!table) return send(400, { error: `Invalid object ${b.object}` });
    const where = b.where?.[b.object];

    if (ep === 'create_objects.fcgi') {
      const injected = state.failNext.find((f) => f.object === b.object && f.times > 0);
      if (injected) {
        injected.times--;
        return send(400, injected.error ?? FK_ERROR);
      }
      for (const v of b.values) {
        for (const [col, ref] of Object.entries(FOREIGN_KEYS[b.object] ?? {})) {
          if (col in v && !db[ref].some((r) => sameInt(r.id, v[col]))) return send(400, FK_ERROR);
        }
      }
      const ids = [];
      for (const v of b.values) {
        if ('value' in v && table.some((r) => sameInt(r.value, v.value) || r.value === v.value)) {
          const [code, body] = DUPLICATE_FORMATS[state.duplicateErrorFormat];
          return send(code, body);
        }
        if ('user_id' in v && !db.users.some((u) => sameInt(u.id, v.user_id))) return send(400, { error: 'FOREIGN KEY constraint failed' });
        if (LINK_TABLES.has(b.object)) {
          if (table.some((r) => Object.keys(v).every((k) => sameInt(r[k], v[k])))) return send(400, { error: `UNIQUE constraint failed: ${b.object}` });
          table.push({ ...v });
          continue;
        }
        if (b.object === 'pins' && table.some((r) => r.user_id === v.user_id)) return send(400, { error: 'UNIQUE constraint failed: pins.user_id' });
        // como no equipamento real: matrícula vazia pode repetir (usuários de outros sistemas)
        if (b.object === 'users' && v.registration && table.some((r) => r.registration === v.registration)) return send(400, { error: 'UNIQUE constraint failed: users.registration' });
        const id = ++seq[b.object];
        table.push({ ...v, id });
        ids.push(id);
      }
      return send(200, { ids });
    }
    if (ep === 'load_objects.fcgi') {
      let rows = table.filter((r) => matches(r, where));
      if (b.offset) rows = rows.slice(b.offset);
      if (b.limit) rows = rows.slice(0, b.limit);
      return send(200, { [b.object]: rows });
    }
    if (ep === 'modify_objects.fcgi') {
      let changes = 0;
      for (const r of table) if (matches(r, where)) { Object.assign(r, b.values); changes++; }
      return send(200, { changes });
    }
    if (ep === 'destroy_objects.fcgi') {
      const before = table.length;
      db[b.object] = table.filter((r) => !matches(r, where));
      return send(200, { changes: before - db[b.object].length });
    }
    return send(404, { error: 'not found' });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ host: `127.0.0.1:${port}`, db, sessions, faces, state, config, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
