/**
 * JSON seguro para inteiros de 64 bits.
 *
 * O campo `cards.value` é unsigned int64. Number do JavaScript só representa
 * inteiros exatos até 2^53 - 1 (9007199254740991); acima disso, JSON.parse e
 * JSON.stringify comuns corrompem o número do cartão sem avisar.
 *
 * - stringify: aceita BigInt e o escreve como número JSON (sem aspas).
 * - parse: inteiros que não cabem em Number viram BigInt; os demais continuam Number.
 */

const MARK = '__cid_bigint__';

export function stringify(value) {
  const json = JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? `${MARK}${v.toString()}` : v));
  return json?.replace(new RegExp(`"${MARK}(-?\\d+)"`, 'g'), '$1');
}

export function parse(text) {
  if (!text) return {};
  // Envolve em aspas só inteiros com 16+ dígitos que estão na posição de valor
  // (após ":", "[" ou ","), fora de strings.
  const guarded = guardBigInts(text);
  return JSON.parse(guarded, (_, v) => {
    if (typeof v === 'string' && v.startsWith(MARK)) {
      const big = BigInt(v.slice(MARK.length));
      return big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)
        ? Number(big)
        : big;
    }
    return v;
  });
}

/** Percorre o texto respeitando strings, para não alterar números dentro delas. */
function guardBigInts(text) {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += text[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let j = i + 1;
      while (j < text.length && /[0-9.eE+-]/.test(text[j])) j++;
      const num = text.slice(i, j);
      out += /^-?\d{16,}$/.test(num) ? `"${MARK}${num}"` : num;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Converte number/string/BigInt para o tipo seguro a enviar (Number se couber, senão BigInt). */
export function toInt64(value) {
  const big = BigInt(value);
  return big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(big) : big;
}

/** Compara dois inteiros que podem vir como Number, BigInt ou string. */
export function sameInt(a, b) {
  if (a === undefined || a === null || b === undefined || b === null) return false;
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return String(a) === String(b);
  }
}
