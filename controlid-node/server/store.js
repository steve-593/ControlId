/**
 * Persistência simples em arquivo JSON (sem banco de dados).
 * Grava em arquivo temporário e renomeia, para não corromper em queda de energia.
 * As gravações são serializadas numa fila.
 */

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';

export class JsonStore {
  /**
   * @param {string} file
   * @param {any} initial  conteúdo quando o arquivo ainda não existe
   */
  constructor(file, initial) {
    this.file = file;
    this.initial = initial;
    this.data = null;
    this._queue = Promise.resolve();
  }

  async load() {
    try {
      this.data = JSON.parse(await readFile(this.file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`Não foi possível ler ${this.file}: ${err.message}`);
      this.data = structuredClone(this.initial);
    }
    return this.data;
  }

  /** Aplica `fn` aos dados e grava. Retorna o que `fn` retornar. */
  update(fn) {
    const run = this._queue.then(async () => {
      const result = await fn(this.data);
      await mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, JSON.stringify(this.data, null, 2));
      await rename(tmp, this.file);
      return result;
    });
    this._queue = run.catch(() => {});
    return run;
  }
}
