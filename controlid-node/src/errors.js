/**
 * Erros da biblioteca.
 *
 * A documentação oficial da Access API não define um formato único de erro
 * para os endpoints de objetos. Por isso o ControlIdError guarda o status HTTP,
 * o corpo bruto e o código (quando existir), e a detecção de duplicidade é
 * feita consultando o equipamento, não pelo texto da mensagem.
 */

export class ControlIdError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number, body?: any, code?: number|null, endpoint?: string}} [info]
   */
  constructor(message, { status, body, code = null, endpoint } = {}) {
    super(message);
    this.name = 'ControlIdError';
    this.status = status;
    this.body = body;
    this.code = code;
    this.endpoint = endpoint;
  }

  /** Apenas uma pista para log. A decisão real é feita consultando o módulo. */
  get looksLikeDuplicate() {
    const text = `${this.message} ${safeStringify(this.body)}`.toLowerCase();
    return ['unique', 'duplicat', 'already exist', 'constraint', 'já existe', 'ja existe']
      .some((h) => text.includes(h));
  }
}

/** Falha de rede, timeout ou equipamento inacessível. */
export class ControlIdConnectionError extends ControlIdError {
  constructor(message, info) {
    super(message, info);
    this.name = 'ControlIdConnectionError';
  }
}

/** Login recusado (usuário/senha incorretos). */
export class ControlIdAuthError extends ControlIdError {
  constructor(message, info) {
    super(message, info);
    this.name = 'ControlIdAuthError';
  }
}

/**
 * Credencial (cartão, QR Code, tag UHF, PIN) já cadastrada em outro usuário.
 * `owner` traz quem é o dono atual no equipamento.
 */
export class DuplicateCredentialError extends ControlIdError {
  /**
   * @param {import('./client.js').CredentialOwner} owner
   * @param {ControlIdError} original
   */
  constructor(owner, original) {
    super(
      `${owner.object} value=${owner.value} já cadastrado no usuário id=${owner.userId} ` +
        `matrícula=${owner.registration ?? '-'} nome=${JSON.stringify(owner.name ?? null)} ` +
        `(resposta do módulo: ${original.message})`,
      { status: original.status, body: original.body, code: original.code, endpoint: original.endpoint },
    );
    this.name = 'DuplicateCredentialError';
    this.owner = owner;
    this.cause = original;
  }
}

/** Face já cadastrada em outro usuário (user_set_image com match=1, erro code 3). */
export class DuplicateFaceError extends ControlIdError {
  constructor(owner, original) {
    super(
      `Face já cadastrada no usuário id=${owner.userId} matrícula=${owner.registration ?? '-'} ` +
        `nome=${JSON.stringify(owner.name ?? null)} (score=${owner.matchScore ?? '-'})`,
      { status: original.status, body: original.body, code: 3, endpoint: original.endpoint },
    );
    this.name = 'DuplicateFaceError';
    this.owner = owner;
    this.cause = original;
  }
}

/** Foto recusada pelo módulo (rosto não detectado, fora de foco etc.). */
export class FaceEnrollError extends ControlIdError {
  constructor(errors, info) {
    super(errors.map((e) => `[${e.code}] ${e.message}`).join('; ') || 'Falha no cadastro facial', {
      ...info,
      code: errors[0]?.code ?? null,
    });
    this.name = 'FaceEnrollError';
    this.errors = errors;
  }
}

function safeStringify(v) {
  try {
    return typeof v === 'string' ? v : JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));
  } catch {
    return String(v);
  }
}
