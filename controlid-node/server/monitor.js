/**
 * Monitor (aba Eventos): servidor que recebe os eventos e os logs do equipamento.
 *
 * Documentação "Introdução ao Monitor" (Access API): com o monitor configurado,
 * o equipamento faz POST em http://<hostname>:<port>/<path>/<evento> a cada
 * evento. A configuração fica na seção `monitor` de set_configuration.fcgi:
 *
 *   {"monitor": {"request_timeout": "5000", "hostname": "192.168.0.20", "port": "8000", "path": "api/notifications"}}
 */

import { HttpError } from './http.js';
import { explainError } from '../src/index.js';

/** Parâmetros da seção `monitor`, na ordem em que são lidos. */
export const MONITOR_FIELDS = Object.freeze([
  'hostname',
  'port',
  'path',
  'request_timeout',
  'alive_interval',
  'enable_photo_upload',
  'inform_access_event_id',
]);

/** Parâmetros que todos os firmwares com monitor têm (leitura de reserva). */
const CORE_FIELDS = Object.freeze(['hostname', 'port', 'path', 'request_timeout']);

export const DEFAULT_PATH = 'api/notifications';

/** Rotas que o equipamento chama no servidor, abaixo de `path` (documentação do Monitor). */
export const MONITOR_EVENTS = Object.freeze([
  ['dao', 'Alterações em access_logs (logs de acesso), templates, cards e alarm_logs'],
  ['door', 'Porta aberta/fechada'],
  ['secbox', 'SecBox aberta/fechada'],
  ['catra_event', 'Giro da catraca (iDBlock)'],
  ['operation_mode', 'Mudança de modo de operação'],
  ['device_is_alive', 'Sinal de vida a cada alive_interval (modo standalone)'],
  ['card', 'Cartão cadastrado no equipamento'],
  ['tag', 'Tag cadastrada (iDAccess)'],
  ['pin', 'PIN cadastrado'],
  ['password', 'Senha cadastrada'],
  ['template', 'Biometria cadastrada (template)'],
  ['fingerprint', 'Biometria cadastrada (imagem)'],
  ['user_image', 'Foto cadastrada no equipamento'],
  ['face_template', 'Template facial cadastrado'],
  ['access_photo', 'Foto do acesso (com enable_photo_upload = 1)'],
  ['usb_drive', 'Pendrive conectado/removido'],
  ['sip_call', 'Chamada SIP'],
].map(([name, description]) => Object.freeze({ name, description })));

/**
 * Lê a seção `monitor`. Firmwares que não conhecem algum parâmetro opcional
 * podem recusar a leitura; nesse caso, lê só os parâmetros básicos.
 * @returns {Promise<{monitor: Record<string,string>, url: string|null}>}
 */
export async function loadMonitorConfig(client) {
  let data;
  try {
    data = await client.getConfiguration({ monitor: [...MONITOR_FIELDS] });
  } catch {
    data = await client.getConfiguration({ monitor: [...CORE_FIELDS] });
  }
  const monitor = Object.fromEntries(Object.entries(data?.monitor ?? {}).map(([k, v]) => [k, v == null ? '' : String(v)]));
  return { monitor, url: monitorUrl(monitor) };
}

/** Endereço base que o equipamento vai chamar, ou null se não houver hostname. */
export function monitorUrl({ hostname, port, path } = {}) {
  if (!hostname) return null;
  const p = String(path ?? '').replace(/^\/+|\/+$/g, '');
  return `http://${hostname}${port ? `:${port}` : ''}/${p}`;
}

const intOrNull = (v, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (!/^\d+$/.test(s) || Number(s) < min || Number(s) > max) {
    throw new HttpError(400, `${label}: informe um número inteiro entre ${min} e ${max}`);
  }
  return String(Number(s));
};

const flagOrNull = (v, label) => {
  if (v === undefined || v === null || v === '') return null;
  if (v === true || v === 1 || v === '1') return '1';
  if (v === false || v === 0 || v === '0') return '0';
  throw new HttpError(400, `${label}: use 0 ou 1`);
};

/**
 * Valida o formulário e monta a seção `monitor`. Parâmetros opcionais vazios
 * não são enviados (o equipamento mantém o valor atual).
 *
 * O campo hostname aceita também uma URL inteira (http://servidor:8000/api/notifications):
 * porta e caminho vêm dela quando não foram informados à parte.
 *
 * @param {Object} input  {hostname, port, path, requestTimeout, aliveInterval, enablePhotoUpload, informAccessEventId, disable}
 * @returns {{values: Record<string,string>, warnings: string[]}}
 */
export function normalizeMonitorInput(input = {}) {
  const warnings = [];
  if (input.disable) {
    return { values: { hostname: '' }, warnings };
  }

  let hostname = String(input.hostname ?? '').trim();
  let port = String(input.port ?? '').trim();
  let path = String(input.path ?? '').trim();

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(hostname)) {
    let url;
    try {
      url = new URL(hostname);
    } catch {
      throw new HttpError(400, 'Endereço do servidor inválido');
    }
    if (!/^https?:$/.test(url.protocol)) throw new HttpError(400, 'Use um endereço http://');
    if (url.protocol === 'https:') {
      warnings.push('A documentação do monitor não cita HTTPS: o equipamento monta o endereço como http://hostname:porta/caminho.');
    }
    hostname = url.hostname;
    if (!port) port = url.port || (url.protocol === 'https:' ? '443' : '80');
    if (!path && url.pathname !== '/') path = url.pathname;
  } else {
    const m = hostname.match(/^([^:/]+):(\d+)(\/.*)?$/);
    if (m) {
      hostname = m[1];
      if (!port) port = m[2];
      if (!path && m[3]) path = m[3];
    } else if (hostname.includes('/')) {
      const i = hostname.indexOf('/');
      if (!path) path = hostname.slice(i);
      hostname = hostname.slice(0, i);
    }
  }

  if (!hostname) throw new HttpError(400, 'Informe o IP ou o nome do servidor que vai receber os eventos');
  if (!/^[A-Za-z0-9.-]+$/.test(hostname)) throw new HttpError(400, `Hostname inválido: "${hostname}"`);

  const values = {
    hostname,
    port: intOrNull(port, 'Porta', { min: 1, max: 65535 }) ?? '80',
    path: path.replace(/^\/+|\/+$/g, '') || DEFAULT_PATH,
  };
  const optional = {
    request_timeout: intOrNull(input.requestTimeout, 'Tempo limite da requisição', { min: 1 }),
    alive_interval: intOrNull(input.aliveInterval, 'Intervalo do sinal de vida', { min: 1 }),
    enable_photo_upload: flagOrNull(input.enablePhotoUpload, 'Foto do acesso'),
    inform_access_event_id: flagOrNull(input.informAccessEventId, 'ID do evento de acesso'),
  };
  for (const [k, v] of Object.entries(optional)) if (v !== null) values[k] = v;
  return { values, warnings };
}

/**
 * Grava a seção `monitor` em vários equipamentos e lê de volta o que ficou.
 * @returns {Promise<{values: Record<string,string>, warnings: string[], results: object[]}>}
 */
export async function applyMonitorConfig(devices, deviceIds, input) {
  const { values, warnings } = normalizeMonitorInput(input);
  for (const id of deviceIds) devices.client(id); // 404 antes de gravar em qualquer um

  const results = await Promise.all(
    deviceIds.map(async (deviceId) => {
      const client = devices.client(deviceId);
      try {
        await client.setConfiguration({ monitor: values });
      } catch (err) {
        const { message, detail, known } = explainError(err);
        return { deviceId, ok: false, error: message, detail, known };
      }
      // a gravação deu certo; a leitura de volta é só conferência
      const current = await loadMonitorConfig(client).catch(() => null);
      const mismatch = current
        ? Object.entries(values).filter(([k, v]) => k in current.monitor && current.monitor[k] !== v).map(([k]) => k)
        : [];
      return { deviceId, ok: true, monitor: current?.monitor ?? null, url: current?.url ?? monitorUrl(values), mismatch };
    }),
  );
  return { values, warnings, results };
}
