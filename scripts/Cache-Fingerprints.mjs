import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = (file) =>
  readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const hash = (...inputs) => createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
const frontend = JSON.parse(read('package.json'));
delete frontend.version;

const cargo = read('src-tauri/Cargo.toml').replace(
  /(^\[package\]\n[^[]*?)^version\s*=\s*"[^"\n]+"\n/m,
  '$1',
);
const lock = read('src-tauri/Cargo.lock').replace(
  /^(\[\[package\]\]\nname = "butter_manager"\n)version = "[^"\n]+"\n/m,
  '$1',
);

console.log(`frontend=${hash(frontend)}`);
console.log(`rust=${hash(cargo, lock)}`);
