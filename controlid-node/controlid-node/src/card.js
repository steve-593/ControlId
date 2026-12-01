/**
 * Número de cartão digitado -> `cards.value` da API.
 *
 * O formato é escolhido explicitamente, e define como o texto é lido:
 *
 *   raw      hexadecimal lido como número inteiro (value = 0xHEX)
 *   raw_rev  hexadecimal com bytes invertidos (UID Mifare lido LSB primeiro)
 *   w26      Wiegand 26 em decimal "área,código" (área 0–255, código 0–65535)
 *   w34      Wiegand 34 em decimal "área,código" (área 0–65535, código 0–65535)
 *
 * Nos formatos Wiegand o value é `área × 2^32 + código` (padrão Control iD).
 */

import { toInt64 } from './json.js';
import { wiegandToCardValue, cardValueToWiegand } from './wiegand.js';

export const CARD_FORMATS = Object.freeze({
  raw: 'Hex',
  raw_rev: 'Hex invertido',
  w26: 'Wiegand 26',
  w34: 'Wiegand 34',
});

/** Exemplo de entrada de cada formato (placeholder da interface). */
export const CARD_FORMAT_EXAMPLES = Object.freeze({
  raw: 'Hex (ex.: 7BB26E)',
  raw_rev: 'Hex (ex.: 6EB27B)',
  w26: 'Área,código (ex.: 123,45678)',
  w34: 'Área,código (ex.: 1234,45678)',
});

/** Bits da área em cada formato Wiegand (o código tem sempre 16 bits). */
const WIEGAND_FACILITY_BITS = { w26: 8, w34: 16 };

/** Leituras possíveis de um hexadecimal, para o conversor. */
export const HEX_INTERPRETATIONS = Object.freeze({
  raw: 'Hex direto (inteiro)',
  raw_rev: 'Hex com bytes invertidos',
  w26: 'Bits Wiegand 26 (24 bits: área 8 + código 16)',
  w34: 'Bits Wiegand 34 (32 bits: área 16 + código 16)',
});

const MAX_U64 = (1n << 64n) - 1n;

/** Remove "0x", espaços, ":" e "-" e valida. */
export function normalizeHex(hex) {
  const s = String(hex ?? '').trim().replace(/^0x/i, '').replace(/[\s:-]/g, '').toUpperCase();
  if (!s) throw new TypeError('Hexadecimal vazio');
  if (!/^[0-9A-F]+$/.test(s)) throw new TypeError(`Hexadecimal inválido: ${hex}`);
  if (s.length > 16) throw new RangeError(`Hexadecimal com mais de 64 bits: ${hex}`);
  return s;
}

/** "123,45678" (também aceita "." "/" ";" ou espaço como separador) -> { facility, code } */
export function parseWiegandInput(input, format = 'w26') {
  const bits = WIEGAND_FACILITY_BITS[format];
  if (!bits) throw new TypeError(`Formato Wiegand desconhecido: ${format}`);
  const m = String(input ?? '').trim().match(/^(\d+)\s*[,./; ]\s*(\d+)$/);
  if (!m) throw new TypeError(`Use área,código em decimal (ex.: 123,45678), recebido: ${input}`);
  const facility = BigInt(m[1]);
  const code = BigInt(m[2]);
  const maxFacility = (1n << BigInt(bits)) - 1n;
  if (facility > maxFacility) throw new RangeError(`Área ${facility} acima de ${maxFacility} (${CARD_FORMATS[format]})`);
  if (code > 0xffffn) throw new RangeError(`Código ${code} acima de 65535`);
  return { facility: Number(facility), code: Number(code) };
}

/**
 * Converte o número digitado no formato escolhido.
 * @returns {{number: string, value: number|bigint}}  number = texto normalizado para exibir
 */
export function cardInputToValue(input, format = 'raw') {
  if (WIEGAND_FACILITY_BITS[format]) {
    const { facility, code } = parseWiegandInput(input, format);
    return { number: `${facility},${code}`, value: wiegandToCardValue(facility, code) };
  }
  if (format === 'raw' || format === 'raw_rev') {
    const hex = normalizeHex(input);
    return { number: hex, value: hexToCardValue(hex, format) };
  }
  throw new TypeError(`Formato de cartão desconhecido: ${format}`);
}

/**
 * Lê um hexadecimal conforme a interpretação (ver HEX_INTERPRETATIONS).
 * @returns {number|bigint} value da API
 */
export function hexToCardValue(hex, format = 'raw') {
  const h = normalizeHex(hex);
  const n = BigInt(`0x${h}`);
  switch (format) {
    case 'raw':
      return toInt64(n);
    case 'raw_rev': {
      const padded = h.length % 2 ? `0${h}` : h;
      const reversed = padded.match(/../g).reverse().join('');
      return toInt64(BigInt(`0x${reversed}`));
    }
    case 'w26': {
      if (n > 0xffffffn) throw new RangeError(`Wiegand 26 aceita no máximo 6 dígitos hex (24 bits): ${hex}`);
      return wiegandToCardValue(n >> 16n, n & 0xffffn);
    }
    case 'w34': {
      if (n > 0xffffffffn) throw new RangeError(`Wiegand 34 aceita no máximo 8 dígitos hex (32 bits): ${hex}`);
      return wiegandToCardValue(n >> 16n, n & 0xffffn);
    }
    default:
      throw new TypeError(`Formato de cartão desconhecido: ${format}`);
  }
}

/** Todas as interpretações possíveis de um hex (para a tela de conversão). */
export function describeHex(hex) {
  const h = normalizeHex(hex);
  const out = { hex: h, formats: {} };
  for (const format of Object.keys(HEX_INTERPRETATIONS)) {
    try {
      const value = hexToCardValue(h, format);
      out.formats[format] = { value: String(value), ...stringifyWiegand(value) };
    } catch (err) {
      out.formats[format] = { error: err.message };
    }
  }
  return out;
}

/** Como exibir um value vindo do equipamento. */
export function describeCardValue(value) {
  const v = BigInt(value);
  if (v < 0n || v > MAX_U64) throw new RangeError(`value fora de unsigned int64: ${value}`);
  return { value: v.toString(), hex: v.toString(16).toUpperCase(), ...stringifyWiegand(v) };
}

function stringifyWiegand(value) {
  const { facility, code } = cardValueToWiegand(value);
  return { facility: String(facility), code: String(code), wiegand: `${facility},${code}` };
}
