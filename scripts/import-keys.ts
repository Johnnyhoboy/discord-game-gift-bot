import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ConfigurationError, databasePath, readGuildId } from '../src/config.ts';
import { importSummary, parseInventory } from '../src/inventory.ts';
import { GiveawayStore } from '../src/store.ts';

try {
  const { positionals: [path], values } = parseArgs({
    allowPositionals: true,
    options: { preview: { type: 'boolean', default: false } },
  });
  if (!path) throw new ConfigurationError('Usage: npm run import:keys -- <text-file> [--preview]');
  const guildId = readGuildId();
  const { entries, invalidLines, otherPlatformLines } = parseInventory(readFileSync(path, 'utf8'));
  const store = new GiveawayStore(databasePath());
  try {
    const counts = store.importInventory(guildId, entries, values.preview);
    console.log(importSummary(counts, invalidLines, values.preview, otherPlatformLines));
  } finally {
    store.close();
  }
} catch (error) {
  console.error(error instanceof ConfigurationError ? error.message :
    'Key import failed. Check the arguments, UTF-8 text file, and database path.');
  process.exitCode = 1;
}
