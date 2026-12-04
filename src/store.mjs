import { writeFile, readFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 原子 JSON 持久化（临时文件 + rename）。 */
export class JsonStore {
  constructor(path) {
    this.path = path;
  }

  async load() {
    try {
      const text = await readFile(this.path, 'utf8');
      return JSON.parse(text);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async save(data) {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await rename(tmp, this.path);
  }
}
