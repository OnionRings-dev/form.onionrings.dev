'use strict';
// Archivio JSON su file, con scrittura atomica (file temporaneo + fsync + rename).
// Sufficiente per un singolo processo Node; per carichi maggiori va sostituito con un DB vero.
const fs = require('fs');
const path = require('path');

const EMPTY = () => ({ users: [], surveys: [], votes: [], feedback: [], forms: [], formResponses: [], seededForms: [], apiTokens: [] });

class Store {
  constructor(file) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.data = EMPTY();
    if (fs.existsSync(file)) this.reload();
    else this.save();
  }

  // Ricarica dal disco mantenendo gli stessi array (chi ha un riferimento a store.data resta valido).
  reload() {
    const fromDisk = { ...EMPTY(), ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
    for (const key of Object.keys(fromDisk)) {
      if (Array.isArray(this.data[key]) && Array.isArray(fromDisk[key])) this.data[key].splice(0, Infinity, ...fromDisk[key]);
      else this.data[key] = fromDisk[key];
    }
  }

  // Salva su disco. Se la scrittura fallisce, le modifiche in memoria vengono annullate
  // ricaricando l'ultimo stato valido, così memoria e disco non divergono.
  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      const fd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(this.data, null, 2));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.file);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      if (fs.existsSync(this.file)) this.reload();
      throw err;
    }
  }

  mutate(fn) {
    const result = fn(this.data);
    this.save();
    return result;
  }
}

module.exports = { Store };
