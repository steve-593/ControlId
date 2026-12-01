/**
 * Tradução dos erros para mensagens de tratativa em português.
 *
 * Cada erro vira:
 *   message  o que aconteceu e o que fazer (a nossa tratativa)
 *   detail   o que o módulo respondeu de fato (endpoint, HTTP, código, corpo), para investigação
 *   known    true quando existe tratativa específica; false quando só repassamos o erro do módulo
 *
 * Quando não há tratativa, a mensagem traz o erro do módulo, para que ele apareça
 * em qualquer lugar onde só a mensagem é exibida.
 */

import {
  ControlIdError,
  ControlIdConnectionError,
  ControlIdAuthError,
  DuplicateCredentialError,
  DuplicateFaceError,
  FaceEnrollError,
} from './errors.js';

/**
 * @typedef {Object} ExplainedError
 * @property {string} message
 * @property {string|null} detail
 * @property {boolean} known
 * @property {string} kind
 */

export const CREDENTIAL_LABELS = Object.freeze({ cards: 'Cartão', qrcodes: 'QR Code', uhf_tags: 'Tag UHF', pins: 'PIN' });

/**
 * "constraint failed: foreign key constraint failed": o equipamento recusou um vínculo
 * com um registro que não existe nele (regra de acesso, horário ou usuário).
 */
export function isForeignKeyError(err) {
  if (!(err instanceof ControlIdError) || err instanceof ControlIdConnectionError) return false;
  return /foreign key/i.test(`${err.message} ${compact(err.body) ?? ''}`);
}

/** @returns {ExplainedError} */
export function explainError(err) {
  if (err instanceof DuplicateCredentialError) return explainDuplicateCredential(err);
  if (err instanceof DuplicateFaceError) return explainDuplicateFace(err);
  if (err instanceof FaceEnrollError) return explainFaceEnroll(err);
  if (err instanceof ControlIdConnectionError) return explainConnection(err);
  if (err instanceof ControlIdAuthError) return explainAuth(err);
  if (err instanceof ControlIdError) return explainDeviceError(err);
  // validações da própria biblioteca (cartão inválido, imagem grande demais etc.)
  if (err instanceof TypeError || err instanceof RangeError) {
    return { message: err.message, detail: null, known: true, kind: 'validation' };
  }
  const text = err?.message ?? String(err);
  return { message: `Erro interno do sistema: ${text}`, detail: err?.stack ?? null, known: false, kind: 'internal' };
}

/** Texto técnico do erro do módulo: endpoint, HTTP, código e corpo da resposta. */
export function deviceErrorDetail(err) {
  if (!(err instanceof ControlIdError)) return null;
  const head = [
    err.endpoint,
    err.status !== undefined && err.status !== null ? `HTTP ${err.status}` : null,
    err.code !== undefined && err.code !== null ? `código ${err.code}` : null,
  ].filter(Boolean).join(' · ');
  const body = compact(err.body);
  // o corpo costuma conter a própria mensagem; nesse caso mostra só o corpo
  const tail = body && body !== err.message ? `resposta: ${body}` : err.message;
  return [head, tail].filter(Boolean).join(' — ');
}

/**
 * Identificação do dono de uma credencial no equipamento: nome, matrícula e ID.
 * Usuários criados por outros sistemas podem não ter matrícula; nesse caso
 * isso é dito explicitamente e o ID do equipamento serve para localizá-lo.
 */
export function describeOwner(owner) {
  if (!owner) return 'outro usuário';
  const name = owner.name || '(sem nome)';
  const registration = owner.registration ? `matrícula ${owner.registration}` : 'sem matrícula no equipamento';
  const id = owner.userId !== undefined && owner.userId !== null ? `, ID ${owner.userId} no equipamento` : '';
  return `${name} (${registration}${id})`;
}

const ownerText = describeOwner;

function explainDuplicateCredential(err) {
  const o = err.owner;
  const label = CREDENTIAL_LABELS[o.object] ?? o.object;
  const value = o.object === 'pins' ? '****' : String(o.value);
  // err.display: o número como foi cadastrado (ex.: "201,4321 (Wiegand 26)"), quando quem chama informa
  const shown = err.display ? `${err.display} – ${value}` : value;
  return {
    message: `${label} ${shown} já está cadastrado no equipamento para ${ownerText(o)}. ` +
      'Escolha "Transferir para este usuário" para movê-lo ou corrija o cadastro.',
    detail: deviceErrorDetail(err.cause ?? err),
    known: true,
    kind: 'duplicate',
  };
}

function explainDuplicateFace(err) {
  const score = err.owner?.matchScore !== undefined && err.owner?.matchScore !== null ? ` (semelhança ${err.owner.matchScore})` : '';
  return {
    message: `Este rosto já está cadastrado no equipamento para ${ownerText(err.owner)}${score}. ` +
      'Confira se não é a mesma pessoa com outra matrícula.',
    detail: deviceErrorDetail(err.cause ?? err),
    known: true,
    kind: 'duplicate',
  };
}

/** Recusas de foto, reconhecidas pelo texto que o módulo devolve. */
const FACE_RULES = [
  [/not detected|no face|face not found|sem rosto/i, 'Nenhum rosto foi encontrado na foto. Use uma foto de frente, com o rosto inteiro visível e boa iluminação.'],
  [/multiple|more than one|many faces/i, 'A foto tem mais de um rosto. Use uma foto só da pessoa.'],
  [/blur|focus|sharp/i, 'A foto está desfocada. Tire outra foto, com a câmera parada.'],
  [/too small|small face|far/i, 'O rosto está pequeno ou distante na foto. Aproxime ou recorte a foto no rosto.'],
  [/too (big|large|close)|close/i, 'O rosto está perto demais ou cortado. Use uma foto com o rosto inteiro e um pouco de margem.'],
  [/cent(er|re)|position|bound|border|edge/i, 'O rosto não está centralizado ou está cortado na borda da foto.'],
  [/pose|angle|rotat|yaw|pitch|roll|frontal|tilt/i, 'O rosto está inclinado ou de lado. Use uma foto de frente, olhando para a câmera.'],
  [/dark|bright|light|illum|exposure/i, 'A iluminação da foto não está boa (escura ou estourada). Tire outra foto com luz uniforme no rosto.'],
  [/mask|glass|occlu|cover/i, 'Parte do rosto está coberta (máscara, óculos escuros, boné). Use uma foto com o rosto descoberto.'],
  [/quality|low score/i, 'A qualidade da foto é baixa para reconhecimento. Tire outra foto, de frente e com boa iluminação.'],
  [/decode|format|invalid image|jpeg|png|corrupt/i, 'O equipamento não conseguiu abrir a imagem. Envie uma foto JPG ou PNG válida.'],
  [/size|resolution|dimension/i, 'O tamanho ou a resolução da foto não é aceito pelo equipamento. Use uma foto menor que 2 MB e com o rosto nítido.'],
];

function explainFaceEnroll(err) {
  const text = [err.message, ...(err.errors ?? []).map((e) => e?.message ?? '')].join(' ');
  const rule = FACE_RULES.find(([re]) => re.test(text));
  const detail = deviceErrorDetail(err);
  if (rule) return { message: `Foto recusada pelo equipamento: ${rule[1]}`, detail, known: true, kind: 'face' };
  return {
    message: `Foto recusada pelo equipamento, sem tratativa específica. Resposta do módulo: ${err.message}`,
    detail,
    known: false,
    kind: 'face',
  };
}

const CONNECTION_RULES = [
  [/timeout/i, 'O equipamento não respondeu a tempo. Verifique se está ligado, na rede, e se o endereço está correto. Se a rede for lenta, aumente DEVICE_TIMEOUT.'],
  [/ECONNREFUSED/, 'O equipamento recusou a conexão. O IP responde, mas a porta está errada ou a interface web do equipamento está desativada.'],
  [/ENOTFOUND|EAI_AGAIN/, 'O endereço do equipamento não foi encontrado (DNS). Confira o IP/host no cadastro do equipamento.'],
  [/EHOSTUNREACH|ENETUNREACH|EHOSTDOWN/, 'O equipamento está inacessível na rede. Verifique cabo, Wi-Fi, VPN e se o servidor está na mesma rede.'],
  [/ECONNRESET|EPIPE|UND_ERR_SOCKET|other side closed/i, 'A conexão com o equipamento caiu no meio da operação. Tente novamente; se repetir, verifique a rede.'],
  [/CERT|SSL|TLS|self.signed|UNABLE_TO_VERIFY/i, 'Falha no certificado HTTPS do equipamento. Tente cadastrar o endereço com http:// ou ajuste o certificado.'],
  [/bad port/i, 'A porta informada no endereço do equipamento é inválida ou bloqueada. Confira a porta no cadastro (o padrão é 80).'],
  [/Invalid URL|ERR_INVALID_URL/i, 'O endereço cadastrado para o equipamento é inválido. Corrija o IP/host no cadastro.'],
];

function explainConnection(err) {
  const rule = CONNECTION_RULES.find(([re]) => re.test(err.message));
  if (rule) return { message: rule[1], detail: err.message, known: true, kind: 'connection' };
  return {
    message: `Sem comunicação com o equipamento, sem tratativa específica. Erro: ${err.message}`,
    detail: err.message,
    known: false,
    kind: 'connection',
  };
}

function explainAuth(err) {
  const detail = deviceErrorDetail(err) ?? err.message;
  const text = `${err.message} ${compact(err.body) ?? ''}`;
  if (err.status === 401 || /invalid (login|password|user)|incorrect|wrong|unauthori[sz]ed|senha/i.test(text)) {
    return {
      message: 'O equipamento recusou o login: usuário ou senha incorretos. Corrija em Equipamentos › Editar.',
      detail,
      known: true,
      kind: 'auth',
    };
  }
  if (/sem sessão/i.test(err.message)) {
    return {
      message: 'O equipamento aceitou o login mas não devolveu a sessão. Pode ser outro serviço respondendo neste endereço ou firmware incompatível.',
      detail,
      known: true,
      kind: 'auth',
    };
  }
  return {
    message: `Falha no login, sem tratativa específica. Resposta do módulo: ${err.message}`,
    detail,
    known: false,
    kind: 'auth',
  };
}

/** Erros devolvidos pela API do equipamento, reconhecidos pelo texto ou pelo status HTTP. */
const DEVICE_RULES = [
  [/invalid session|session.*(expired|invalid)/i, () => 'A sessão no equipamento expirou e não pôde ser renovada. Faça login de novo no equipamento.'],
  [/UNIQUE constraint failed: users\.registration/i, () => 'Já existe outro usuário com esta matrícula no equipamento.'],
  [/UNIQUE constraint failed: ([\w.]+)/i, (m) => `O equipamento já tem um registro igual (${m[1]}). Atualize a consulta e tente de novo.`],
  [/UNIQUE|duplicat|already exist/i, () => 'O equipamento já tem um registro igual. Atualize a consulta e tente de novo.'],
  [/FOREIGN KEY/i, () => 'O equipamento recusou um vínculo com um registro que não existe nele (horário, regra de acesso ou usuário). ' +
    'Na sincronização de usuários o sistema já ressincroniza os horários e o usuário e tenta de novo sozinho; ' +
    'se o erro continuar depois disso, verifique os horários na Consulta no equipamento.'],
  [/NOT NULL constraint failed: ([\w.]+)/i, (m) => `O equipamento exige um campo que não foi enviado (${m[1]}). Pode ser diferença de firmware.`],
  [/invalid object|no such table|unknown object/i, () => 'Este modelo ou firmware não tem esse recurso (objeto não existe no equipamento).'],
  [/no such column|has no column|unknown (field|column)|invalid (field|column)/i, () => 'Este modelo ou firmware não reconhece um dos campos enviados. Pode ser necessário atualizar o firmware.'],
  [/database is locked|busy/i, () => 'O equipamento está ocupado com outra operação. Aguarde alguns segundos e tente de novo.'],
  [/no space|disk full|storage full|memory full|database or disk is full|limit reached/i, () => 'A memória do equipamento está cheia. Remova usuários/fotos antigos ou verifique a capacidade do modelo.'],
  [/permission|forbidden|not allowed/i, () => 'O usuário cadastrado para o equipamento não tem permissão para esta operação.'],
];

function explainDeviceError(err) {
  const detail = deviceErrorDetail(err);
  const text = `${err.message} ${compact(err.body) ?? ''}`;
  for (const [re, build] of DEVICE_RULES) {
    const m = text.match(re);
    if (m) return { message: build(m), detail, known: true, kind: 'device' };
  }
  if (err.status === 404) {
    return { message: `O equipamento não tem a função ${err.endpoint ?? 'chamada'} (modelo ou firmware sem suporte).`, detail, known: true, kind: 'device' };
  }
  if (err.status === 401 || err.status === 403) {
    return { message: 'O equipamento recusou a operação por falta de autorização. Faça login de novo no equipamento.', detail, known: true, kind: 'device' };
  }
  return {
    message: `O equipamento retornou um erro sem tratativa específica. Resposta do módulo: ${err.message}`,
    detail,
    known: false,
    kind: 'device',
  };
}

function compact(v) {
  if (v === undefined || v === null || v === '') return null;
  let s;
  try {
    s = typeof v === 'string' ? v : JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));
  } catch {
    s = String(v);
  }
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > 600 ? `${s.slice(0, 600)}…` : s;
}
