/**
 * Informações do sistema do equipamento (aba Sistema).
 */

/** Objetos contados na consulta (os que o modelo não tiver ficam com null). */
export const COUNTED_OBJECTS = Object.freeze(['users', 'cards', 'qrcodes', 'uhf_tags', 'pins', 'time_zones', 'access_rules', 'portals']);

/**
 * @returns {Promise<{info: object, counts: Record<string, number|null>, serverTime: string}>}
 *   info: resposta de system_information.fcgi como veio do equipamento
 */
export async function loadSystemInfo(client) {
  const info = await client.getSystemInformation();
  const serverTime = new Date().toISOString();
  const counts = Object.fromEntries(
    await Promise.all(
      COUNTED_OBJECTS.map(async (object) => [
        object,
        await client.loadObjects(object, { fields: ['id'] }).then((rows) => rows.length, () => null),
      ]),
    ),
  );
  return { info, counts, serverTime };
}
