/**
 * Cliente da Access API Control iD (iDFace, iDFace Max, iDFlex, iDAccess...).
 *
 * Endpoints usados (documentação oficial "API Linha de Acesso"):
 *   POST /login.fcgi                {login, password} -> {session}
 *   POST /logout.fcgi?session=      (sem retorno)
 *   POST /session_is_valid.fcgi     -> {session_is_valid}
 *   POST /create_objects.fcgi       {object, values[]} -> {ids[]}
 *   POST /load_objects.fcgi         {object, where, fields, limit, offset, order} -> {<object>: []}
 *   POST /modify_objects.fcgi       {object, values, where} -> {changes}
 *   POST /destroy_objects.fcgi      {object, where} -> {changes}
 *   POST /execute_actions.fcgi      {actions[]}
 *   POST /system_information.fcgi   -> {version, serial, device_id, network, memory, uptime, time, ...}
 *   POST /get_configuration.fcgi    {<seção>: [parâmetros]} -> {<seção>: {parâmetro: valor}}
 *   POST /set_configuration.fcgi    {<seção>: {parâmetro: valor}}
 *   POST /user_set_image.fcgi       ?user_id&timestamp&match  (octet-stream)
 *   GET  /user_get_image.fcgi       ?user_id&get_timestamp
 *   POST /user_destroy_image.fcgi   {user_id | user_ids | dangling | all}
 */

import { parse, stringify, toInt64, sameInt } from './json.js';
import {
  ControlIdError,
  ControlIdAuthError,
  ControlIdConnectionError,
  DuplicateCredentialError,
  DuplicateFaceError,
  FaceEnrollError,
} from './errors.js';
import { explainError } from './explain.js';

/** Objetos cujo campo `value` é único no equipamento (documentação: List of Objects). */
export const CREDENTIAL_OBJECTS = Object.freeze(['cards', 'qrcodes', 'uhf_tags', 'pins']);

/** Política quando a credencial já pertence a outro usuário. */
export const OnDuplicate = Object.freeze({
  /** Lança DuplicateCredentialError (com o dono) e interrompe a exportação. */
  THROW: 'throw',
  /** Registra no relatório (com o dono) e continua com as demais credenciais. */
  REPORT: 'report',
  /** Remove a credencial do dono atual e grava no usuário exportado. */
  TRANSFER: 'transfer',
});

const NOOP_LOGGER = { debug() {}, info() {}, warn() {}, error() {} };
const SESSION_HINT = /session|sess[aã]o|not logged|unauthori[sz]ed|n[aã]o autenticad/i;

/**
 * @typedef {Object} CredentialOwner
 * @property {string} object        cards | qrcodes | uhf_tags | pins
 * @property {number|bigint} credentialId
 * @property {number|bigint|string} value
 * @property {number} userId
 * @property {string|null} registration
 * @property {string|null} name
 *
 * @typedef {Object} CredentialResult
 * @property {string} object
 * @property {number|bigint|string} value
 * @property {'created'|'already_owned'|'duplicate'|'transferred'|'updated'} status
 * @property {CredentialOwner} [owner]   dono encontrado (duplicate/transferred)
 * @property {string} [deviceMessage]    mensagem original do módulo
 */

export class ControlIdClient {
  /**
   * @param {Object} opts
   * @param {string} opts.host             "192.168.0.129", "192.168.0.129:8080" ou "https://..."
   * @param {string} [opts.login='admin']
   * @param {string} [opts.password='admin']
   * @param {number} [opts.timeout=15000]  ms por requisição
   * @param {{debug:Function,info:Function,warn:Function,error:Function}} [opts.logger]
   * @param {any} [opts.dispatcher]        undici Agent (ex.: HTTPS com certificado autoassinado)
   */
  constructor({ host, login = 'admin', password = 'admin', timeout = 15000, logger, dispatcher } = {}) {
    if (!host) throw new TypeError('host é obrigatório');
    const h = String(host).replace(/\/+$/, '');
    this.baseUrl = /^https?:\/\//i.test(h) ? h : `http://${h}`;
    this.credentials = { login, password };
    this.timeout = timeout;
    this.log = { ...NOOP_LOGGER, ...(logger ?? {}) };
    this.dispatcher = dispatcher;
    this._session = null;
    this._loginPromise = null;
  }

  // ========================================================================
  // Sessão
  // ========================================================================

  get session() {
    return this._session;
  }

  get isLoggedIn() {
    return Boolean(this._session);
  }

  /** Faz login e guarda a sessão. Chamadas simultâneas compartilham o mesmo login. */
  async login() {
    if (this._loginPromise) return this._loginPromise;
    this._loginPromise = (async () => {
      try {
        const data = await this.request('login.fcgi', { body: this.credentials, auth: false });
        if (!data?.session) {
          throw new ControlIdAuthError('Login sem sessão na resposta', { body: data, endpoint: 'login.fcgi' });
        }
        this._session = data.session;
        this.log.info(`[controlid] login ok em ${this.baseUrl}`);
        return this._session;
      } catch (err) {
        if (err instanceof ControlIdConnectionError || err instanceof ControlIdAuthError) throw err;
        throw new ControlIdAuthError(`Falha no login: ${err.message}`, err);
      } finally {
        this._loginPromise = null;
      }
    })();
    return this._loginPromise;
  }

  /** Encerra a sessão no equipamento. Nunca lança erro (melhor esforço). */
  async logout() {
    const session = this._session;
    this._session = null;
    if (!session) return;
    try {
      await this.request('logout.fcgi', { auth: false, query: { session } });
      this.log.info('[controlid] logout ok');
    } catch (err) {
      this.log.warn(`[controlid] logout falhou (ignorado): ${err.message}`);
    }
  }

  /** Consulta se a sessão atual ainda é válida no equipamento. */
  async isSessionValid() {
    if (!this._session) return false;
    try {
      const data = await this.request('session_is_valid.fcgi', { auth: false, query: { session: this._session } });
      return data?.session_is_valid === true;
    } catch {
      return false;
    }
  }

  async ensureSession() {
    return this._session ?? this.login();
  }

  /**
   * Executa `fn` com login antes e logout depois (mesmo em caso de erro).
   * @template T
   * @param {(client: ControlIdClient) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async withSession(fn) {
    await this.login();
    try {
      return await fn(this);
    } finally {
      await this.logout();
    }
  }

  // ========================================================================
  // HTTP
  // ========================================================================

  /**
   * Requisição genérica. Faz login automático e refaz uma vez se a sessão expirou.
   * @param {string} endpoint                ex.: "load_objects.fcgi"
   * @param {Object} [o]
   * @param {any} [o.body]                   objeto (JSON) ou Buffer/Uint8Array (octet-stream)
   * @param {Object} [o.query]
   * @param {boolean} [o.auth=true]
   * @param {'POST'|'GET'} [o.method='POST']
   * @param {boolean} [o.raw=false]          devolve Buffer em vez de JSON
   * @param {boolean} [o.allowErrorBody=false] não lança se o corpo tiver erro (quem chama trata)
   */
  async request(endpoint, { body, query, auth = true, method = 'POST', raw = false, allowErrorBody = false, _retry = true } = {}) {
    const url = new URL(`${this.baseUrl}/${endpoint.replace(/^\/+/, '')}`);
    if (auth) url.searchParams.set('session', await this.ensureSession());
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }

    const isBinary = body instanceof Uint8Array || body instanceof ArrayBuffer;
    const init = {
      method,
      headers: { 'Content-Type': isBinary ? 'application/octet-stream' : 'application/json' },
      body: method === 'GET' ? undefined : isBinary ? body : body === undefined ? undefined : stringify(body),
      signal: AbortSignal.timeout(this.timeout),
    };
    if (this.dispatcher) init.dispatcher = this.dispatcher;

    const logged = isBinary
      ? `<${body.byteLength} bytes>`
      : stringify(body && typeof body === 'object' && 'password' in body ? { ...body, password: '***' } : body ?? {});
    this.log.debug(`[controlid] ${method} ${endpoint} ${logged}`);

    let resp;
    try {
      resp = await fetch(url, init);
    } catch (err) {
      // o motivo real fica em err.cause (às vezes num AggregateError, com IPv4 e IPv6)
      const cause = err?.cause;
      const reason = err?.name === 'TimeoutError'
        ? `timeout após ${this.timeout} ms`
        : [cause?.code ?? cause?.errors?.[0]?.code, cause?.message ?? cause?.errors?.[0]?.message].filter(Boolean).join(' ') || err.message;
      throw new ControlIdConnectionError(`Sem comunicação com ${this.baseUrl} (${endpoint}): ${reason}`, { endpoint });
    }

    const buffer = Buffer.from(await resp.arrayBuffer());
    const contentType = resp.headers.get('content-type') ?? '';

    if (raw && resp.ok && !contentType.includes('json')) return buffer;

    const text = buffer.toString('utf8');
    let data;
    try {
      data = parse(text);
    } catch {
      data = text;
    }

    const { message, code } = extractError(data);
    const failed = !resp.ok || Boolean(message);

    if (failed && auth && _retry && (resp.status === 401 || SESSION_HINT.test(message ?? ''))) {
      this.log.warn(`[controlid] sessão inválida em ${endpoint}, refazendo login...`);
      this._session = null;
      return this.request(endpoint, { body, query, auth, method, raw, allowErrorBody, _retry: false });
    }

    if (failed && !(allowErrorBody && resp.ok)) {
      throw new ControlIdError(message ?? `HTTP ${resp.status}`, { status: resp.status, body: data, code, endpoint });
    }
    return data;
  }

  // ========================================================================
  // Objetos (CRUD)
  // ========================================================================

  /** @returns {Promise<Array<number>>} ids criados */
  async createObjects(object, values) {
    const data = await this.request('create_objects.fcgi', { body: { object, values } });
    return data?.ids ?? [];
  }

  /**
   * @param {string} object
   * @param {Object} [o]
   * @param {Object} [o.where]   filtro só deste objeto, ex.: { id: 1 } ou { id: { '>=': 1 } }
   * @param {Object} [o.whereRaw] `where` completo, no formato da API
   * @param {string[]} [o.fields]
   * @param {number} [o.limit]
   * @param {number} [o.offset]
   * @param {Array} [o.order]
   */
  async loadObjects(object, { where, whereRaw, fields, limit, offset, order } = {}) {
    const body = { object };
    if (whereRaw) body.where = whereRaw;
    else if (where) body.where = { [object]: where };
    if (fields) body.fields = fields;
    if (limit !== undefined) body.limit = limit;
    if (offset !== undefined) body.offset = offset;
    if (order) body.order = order;
    const data = await this.request('load_objects.fcgi', { body });
    return data?.[object] ?? [];
  }

  /** Carrega tudo em páginas (útil para bases grandes). */
  async *iterateObjects(object, { where, fields, pageSize = 500 } = {}) {
    for (let offset = 0; ; offset += pageSize) {
      const page = await this.loadObjects(object, { where, fields, limit: pageSize, offset });
      yield* page;
      if (page.length < pageSize) return;
    }
  }

  /** @returns {Promise<number>} quantidade de registros alterados */
  async modifyObjects(object, values, where) {
    const data = await this.request('modify_objects.fcgi', { body: { object, values, where: { [object]: where } } });
    return data?.changes ?? 0;
  }

  /** @returns {Promise<number>} quantidade de registros removidos */
  async destroyObjects(object, where) {
    if (!where || Object.keys(where).length === 0) {
      throw new TypeError('destroyObjects sem filtro apagaria todos os registros; use destroyAll explicitamente');
    }
    const data = await this.request('destroy_objects.fcgi', { body: { object, where: { [object]: where } } });
    return data?.changes ?? 0;
  }

  // ========================================================================
  // Ações
  // ========================================================================

  async executeActions(actions) {
    return this.request('execute_actions.fcgi', { body: { actions } });
  }

  // ========================================================================
  // Sistema
  // ========================================================================

  /**
   * Informações do equipamento: firmware (`version`), `serial`, `device_id`,
   * `network` (ip, mac, máscara, gateway, DNS, porta web, SSL), `memory`
   * (disco e RAM), `uptime`, `time` (relógio, Unix), `online`, `license`...
   * Os campos variam conforme o modelo e a versão do firmware.
   */
  async getSystemInformation() {
    return (await this.request('system_information.fcgi', { body: {} })) ?? {};
  }

  /**
   * Lê parâmetros de configuração.
   * @param {Record<string, string[]>} fields  ex.: {monitor: ['hostname', 'port']}
   * @returns {Promise<Record<string, Record<string, string>>>} ex.: {monitor: {hostname: '...', port: '...'}}
   */
  async getConfiguration(fields) {
    return (await this.request('get_configuration.fcgi', { body: fields })) ?? {};
  }

  /**
   * Altera parâmetros de configuração. Os valores vão como string, como nos
   * exemplos da documentação.
   * @param {Record<string, Record<string, string|number>>} values  ex.: {monitor: {hostname: '...'}}
   */
  async setConfiguration(values) {
    const body = Object.fromEntries(
      Object.entries(values).map(([section, params]) => [
        section,
        Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
      ]),
    );
    return this.request('set_configuration.fcgi', { body });
  }

  /**
   * Libera o relé/porta. Formato da documentação para controladores gerais
   * ({action:"door", parameters:"door=1"}). iDFlex, iDBlock, iDAccess Pro/Nano e
   * iDFace com SecBox usam outros parâmetros: nesses, use executeActions().
   */
  async openDoor(door = 1) {
    return this.executeActions([{ action: 'door', parameters: `door=${door}` }]);
  }

  // ========================================================================
  // Usuários
  // ========================================================================

  async findUserById(id) {
    return (await this.loadObjects('users', { where: { id: toInt64(id) }, limit: 1 }))[0] ?? null;
  }

  async findUserByRegistration(registration) {
    return (await this.loadObjects('users', { where: { registration: String(registration) }, limit: 1 }))[0] ?? null;
  }

  /**
   * Cria o usuário ou atualiza se a matrícula já existir.
   * @param {{registration: string, name: string, [k: string]: any}} user
   * @returns {Promise<{id: number, created: boolean}>}
   */
  async upsertUser(user) {
    if (!user?.registration) throw new TypeError('user.registration é obrigatório');
    const data = { ...user, registration: String(user.registration) };
    delete data.id;

    const existing = await this.findUserByRegistration(data.registration);
    if (existing) {
      const changed = Object.entries(data).some(([k, v]) => existing[k] !== v);
      if (changed) await this.modifyObjects('users', data, { id: existing.id });
      return { id: existing.id, created: false };
    }
    const [id] = await this.createObjects('users', [data]);
    return { id, created: true };
  }

  /** Remove o usuário e as credenciais/foto vinculadas a ele. */
  async deleteUser(userId) {
    for (const object of CREDENTIAL_OBJECTS) {
      await this.destroyObjects(object, { user_id: toInt64(userId) }).catch((e) =>
        this.log.warn(`[controlid] não removeu ${object} do usuário ${userId}: ${e.message}`),
      );
    }
    await this.destroyUserImage({ userId }).catch(() => {});
    return this.destroyObjects('users', { id: toInt64(userId) });
  }

  async listUserCredentials(userId) {
    const out = {};
    for (const object of CREDENTIAL_OBJECTS) {
      try {
        out[object] = await this.loadObjects(object, { where: { user_id: toInt64(userId) } });
      } catch (e) {
        out[object] = []; // objeto inexistente neste modelo/firmware
        this.log.debug(`[controlid] ${object} indisponível: ${e.message}`);
      }
    }
    return out;
  }

  // ========================================================================
  // Credenciais (cartão, QR Code, UHF, PIN)
  // ========================================================================

  /**
   * Pesquisa no equipamento com qual usuário está a credencial.
   * @returns {Promise<CredentialOwner|null>}
   */
  async findCredentialOwner(object, value) {
    assertCredentialObject(object);
    const rows = await this.loadObjects(object, { where: { value: normalizeValue(object, value) }, limit: 1 });
    if (!rows.length) return null;
    const row = rows[0];
    const user = row.user_id !== undefined ? await this.findUserById(row.user_id) : null;
    return {
      object,
      credentialId: row.id,
      value: row.value,
      userId: row.user_id,
      // usuários criados por outros sistemas costumam ter matrícula vazia ("")
      registration: user?.registration || null,
      name: user?.name || null,
    };
  }

  findCardOwner(cardValue) {
    return this.findCredentialOwner('cards', cardValue);
  }

  /**
   * Grava uma credencial para o usuário. Em QUALQUER falha, consulta o
   * equipamento pelo valor (a mensagem de erro não é documentada):
   *   - pertence a outro usuário -> aplica a política `onDuplicate`
   *   - já pertence a este usuário -> 'already_owned'
   *   - não existe                -> relança o erro original (não era duplicidade)
   *
   * @param {'cards'|'qrcodes'|'uhf_tags'|'pins'} object
   * @param {number|bigint|string} value
   * @param {number} userId
   * @param {{onDuplicate?: 'throw'|'report'|'transfer'}} [opts]
   * @returns {Promise<CredentialResult>}
   */
  async addCredential(object, value, userId, { onDuplicate = OnDuplicate.THROW } = {}) {
    assertCredentialObject(object);
    const v = normalizeValue(object, value);

    // PIN: cada usuário só pode ter um (user_id é único em pins) -> atualiza se já existir
    if (object === 'pins') {
      const current = await this.loadObjects('pins', { where: { user_id: toInt64(userId) }, limit: 1 });
      if (current.length) {
        if (current[0].value === v) return { object, value: v, status: 'already_owned' };
        try {
          await this.modifyObjects('pins', { value: v }, { id: current[0].id });
          return { object, value: v, status: 'updated' };
        } catch (err) {
          return this._handleCredentialFailure(err, object, v, userId, onDuplicate);
        }
      }
    }

    try {
      await this.createObjects(object, [{ value: v, user_id: toInt64(userId) }]);
      return { object, value: v, status: 'created' };
    } catch (err) {
      return this._handleCredentialFailure(err, object, v, userId, onDuplicate);
    }
  }

  async _handleCredentialFailure(err, object, value, userId, onDuplicate) {
    if (!(err instanceof ControlIdError) || err instanceof ControlIdConnectionError) throw err;

    this.log.warn(
      `[controlid] falha ao gravar ${object}=${value} (HTTP ${err.status}, code ${err.code ?? '-'}): ` +
        `${err.message}${err.looksLikeDuplicate ? ' [parece duplicidade]' : ''} — consultando dono...`,
    );

    let owner;
    try {
      owner = await this.findCredentialOwner(object, value);
    } catch (lookupErr) {
      this.log.error(`[controlid] não foi possível consultar o dono: ${lookupErr.message}`);
      throw err;
    }

    if (!owner) throw err; // não era duplicidade
    if (sameInt(owner.userId, userId)) {
      this.log.info(`[controlid] ${object}=${value} já estava vinculado a este usuário`);
      return { object, value, status: 'already_owned' };
    }

    this.log.warn(
      `[controlid] ${object}=${value} pertence a id=${owner.userId} matrícula=${owner.registration ?? '(vazia)'} nome=${owner.name}`,
    );

    switch (onDuplicate) {
      case OnDuplicate.REPORT:
        return { object, value, status: 'duplicate', owner, deviceMessage: err.message };

      case OnDuplicate.TRANSFER: {
        await this.destroyObjects(object, { id: toInt64(owner.credentialId) });
        await this.createObjects(object, [{ value, user_id: toInt64(userId) }]);
        this.log.warn(`[controlid] ${object}=${value} transferido de ${owner.userId} para ${userId}`);
        return { object, value, status: 'transferred', owner, deviceMessage: err.message };
      }

      default:
        throw new DuplicateCredentialError(owner, err);
    }
  }

  /** Remove uma credencial pelo valor. @returns {Promise<number>} */
  async removeCredential(object, value) {
    assertCredentialObject(object);
    return this.destroyObjects(object, { value: normalizeValue(object, value) });
  }

  // ========================================================================
  // Face
  // ========================================================================

  /**
   * Cadastra a foto do usuário (JPG/PNG, < 2 MB).
   * Com match=true, o módulo recusa se o rosto já pertence a outro usuário
   * (erro code 3 + info.match_user_id): aqui isso vira DuplicateFaceError com o dono.
   *
   * @param {number} userId
   * @param {Buffer|Uint8Array} image
   * @param {{match?: boolean, timestamp?: number, bypassQualityScore?: boolean}} [opts]
   */
  async setUserImage(userId, image, { match = true, timestamp, bypassQualityScore = false } = {}) {
    if (!(image instanceof Uint8Array)) throw new TypeError('image deve ser Buffer/Uint8Array');
    if (image.byteLength >= 2 * 1024 * 1024) throw new RangeError('A imagem deve ter menos de 2 MB');

    const query = {
      user_id: userId,
      timestamp: timestamp ?? Math.floor(Date.now() / 1000),
      match: match ? 1 : 0,
    };
    if (bypassQualityScore) query.bypass_quality_score = 1;

    let data;
    try {
      data = await this.request('user_set_image.fcgi', { body: image, query, allowErrorBody: true });
    } catch (err) {
      if (err instanceof ControlIdError && Array.isArray(err.body?.errors)) data = err.body;
      else throw err;
    }

    if (data?.success === true || (!data?.errors?.length && data?.success !== false)) return data;

    const errors = data?.errors ?? [];
    const dup = errors.find((e) => e.code === 3);
    if (dup) {
      const matchUserId = dup.info?.match_user_id;
      const user = matchUserId !== undefined ? await this.findUserById(matchUserId).catch(() => null) : null;
      throw new DuplicateFaceError(
        {
          userId: matchUserId ?? null,
          registration: user?.registration || null,
          name: user?.name || null,
          matchScore: dup.info?.match_score ?? dup.info?.match_confidence ?? dup.info?.match_similarity ?? null,
        },
        new ControlIdError(dup.message ?? 'Face exists', { body: data, code: 3, endpoint: 'user_set_image.fcgi' }),
      );
    }
    throw new FaceEnrollError(errors, { body: data, endpoint: 'user_set_image.fcgi' });
  }

  /** @returns {Promise<Buffer>} JPG */
  async getUserImage(userId) {
    return this.request('user_get_image.fcgi', { method: 'GET', query: { user_id: userId, get_timestamp: 0 }, raw: true });
  }

  /** @param {{userId?: number, userIds?: number[], dangling?: boolean, all?: boolean}} o */
  async destroyUserImage({ userId, userIds, dangling, all } = {}) {
    const body = {};
    if (userId !== undefined) body.user_id = toInt64(userId);
    if (userIds) body.user_ids = userIds.map(toInt64);
    if (dangling) body.dangling = true;
    if (all) body.all = true;
    return this.request('user_destroy_image.fcgi', { body });
  }

  // ========================================================================
  // Exportação completa
  // ========================================================================

  /**
   * Exporta um usuário com todas as credenciais.
   *
   * @param {Object} p
   * @param {{registration: string, name: string, [k: string]: any}} p.user
   * @param {Array<number|bigint|string>} [p.cards]    valores da API (use wiegandToCardValue/parseCardInput)
   * @param {string[]} [p.qrcodes]
   * @param {string[]} [p.uhfTags]
   * @param {string}   [p.pin]
   * @param {Buffer}   [p.face]                       JPG/PNG
   * @param {boolean}  [p.faceMatch=true]             recusar rosto já cadastrado em outro usuário
   * @param {'throw'|'report'|'transfer'} [p.onDuplicate='report']
   */
  async exportUser({ user, cards = [], qrcodes = [], uhfTags = [], pin, face, faceMatch = true, onDuplicate = OnDuplicate.REPORT }) {
    const { id: userId, created } = await this.upsertUser(user);
    const report = {
      userId,
      registration: String(user.registration),
      created,
      credentials: /** @type {CredentialResult[]} */ ([]),
      face: null,
      duplicates: /** @type {CredentialResult[]} */ ([]),
      ok: true,
    };

    const jobs = [
      ...cards.map((v) => ['cards', v]),
      ...qrcodes.map((v) => ['qrcodes', v]),
      ...uhfTags.map((v) => ['uhf_tags', v]),
      ...(pin !== undefined && pin !== null && pin !== '' ? [['pins', pin]] : []),
    ];

    for (const [object, value] of jobs) {
      const result = await this.addCredential(object, value, userId, { onDuplicate });
      report.credentials.push(result);
      if (result.status === 'duplicate') report.duplicates.push(result);
    }

    if (face) {
      try {
        report.face = { status: 'created', result: await this.setUserImage(userId, face, { match: faceMatch }) };
      } catch (err) {
        if (onDuplicate === OnDuplicate.THROW) throw err;
        const explained = explainError(err);
        report.face = {
          status: err instanceof DuplicateFaceError ? 'duplicate' : 'error',
          owner: err.owner,
          errors: err.errors,
          message: explained.message,
          detail: explained.detail,
          known: explained.known,
        };
      }
    }

    report.ok = report.duplicates.length === 0 && (!report.face || report.face.status === 'created');
    return report;
  }
}

// ==========================================================================
// Auxiliares
// ==========================================================================

/**
 * Extrai mensagem/código dos formatos de erro vistos na API Control iD:
 *   {"error": "texto"}  |  {"error": "texto", "error_code": 3}
 *   {"error": {"code": 1, "message": "texto"}}
 *   {"errors": [{"code": 7, "message": "texto"}]}  |  {"success": false}
 *   texto puro (HTML/plain) em erros de servidor
 */
export function extractError(body) {
  if (typeof body === 'string') return { message: body.trim() || null, code: null };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { message: null, code: null };

  const err = body.error;
  if (err && typeof err === 'object') return { message: err.message ?? stringify(err), code: err.code ?? null };
  if (err) return { message: String(err), code: body.error_code ?? body.code ?? null };

  if (Array.isArray(body.errors) && body.errors.length) {
    const msgs = body.errors.map((e) => (e && typeof e === 'object' ? e.message ?? stringify(e) : String(e)));
    return { message: msgs.join('; '), code: body.errors[0]?.code ?? null };
  }
  if (body.success === false) return { message: body.message ?? 'success=false', code: body.code ?? null };
  return { message: null, code: null };
}

function assertCredentialObject(object) {
  if (!CREDENTIAL_OBJECTS.includes(object)) {
    throw new TypeError(`Objeto de credencial inválido: ${object} (use ${CREDENTIAL_OBJECTS.join(', ')})`);
  }
}

/** cards.value é unsigned int64 (numérico); qrcodes/uhf_tags/pins usam string. */
function normalizeValue(object, value) {
  if (object === 'cards') {
    const v = toInt64(value);
    if (BigInt(v) < 0n) throw new RangeError('cards.value não pode ser negativo');
    return v;
  }
  return String(value);
}
