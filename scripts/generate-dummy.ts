import { randomInt } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseInventory } from '../src/inventory.ts';

const fixture = readFileSync(new URL('../examples/dummy-keys.txt', import.meta.url), 'utf8');
const { entries: games } = parseInventory(fixture);
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const keys = new Set<string>();
const text = games.map(({ title, steamAppId }) => {
  let key: string;
  do {
    key = `DUMMY-${group()}-${group()}`;
  } while (keys.has(key));
  keys.add(key);
  return `${title} : ${key}${steamAppId === undefined ? '' : ` | ${steamAppId}`}`;
}).join('\n') + '\n';

const output = process.argv[2];
if (output) {
  try {
    writeFileSync(output, text, { encoding: 'utf8', flag: 'wx' });
    console.log(`Wrote ${games.length} dummy keys.`);
  } catch {
    console.error('Couldn’t create the file. Choose a new path in an existing directory.');
    process.exitCode = 1;
  }
} else {
  process.stdout.write(text);
}

function group() {
  return Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join('');
}
