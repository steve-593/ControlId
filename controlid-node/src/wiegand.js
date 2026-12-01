/**
 * Conversões de número de cartão.
 *
 * Nos leitores Control iD (Mifare/ASK, padrão) o `cards.value` é
 * `área × 2^32 + código`. No iDFace Max com leitor HID o deslocamento é o
 * número de bits do código no formato Wiegand (16 no Wiegand 26).
 */

import { toInt64 } from './json.js';

/** área,código -> value da API */
export function wiegandToCardValue(facility, code, codeBits = 32) {
  const f = BigInt(facility);
  const c = BigInt(code);
  if (f < 0n || c < 0n) throw new RangeError('área e código não podem ser negativos');
  if (c >= 1n << BigInt(codeBits)) throw new RangeError(`código ${c} não cabe em ${codeBits} bits`);
  return toInt64((f << BigInt(codeBits)) + c);
}

/** value da API -> { facility, code } (deslocamento de 32 bits) */
export function cardValueToWiegand(value, codeBits = 32) {
  const v = BigInt(value);
  const mask = (1n << BigInt(codeBits)) - 1n;
  return { facility: toInt64(v >> BigInt(codeBits)), code: toInt64(v & mask) };
}

/** Aceita "área,código", "área.código" ou o value direto (decimal). */
export function parseCardInput(input) {
  const s = String(input).trim();
  const m = s.match(/^(\d+)\s*[,.]\s*(\d+)$/);
  if (m) return wiegandToCardValue(m[1], m[2]);
  if (!/^\d+$/.test(s)) throw new TypeError(`Número de cartão inválido: ${input}`);
  return toInt64(s);
}
