import { parseSteamAppId } from './steam.ts';

export type InventoryEntry = { title: string; titleKey: string; key: string; steamAppId?: number };

const entryPattern = /^(.+):\s*((?:[A-Z0-9]{5}-){2}[A-Z0-9]{5})(?:\s*\|\s*(.+))?$/i;
const keyInTitle = /\b(?:[A-Z0-9]{5}-){2}[A-Z0-9]{5}\b/i;

export function parseInventory(text: string) {
  const entries: InventoryEntry[] = [];
  const invalidLines: number[] = [];
  for (const [index, value] of text.split(/\r\n|\r|\n/).entries()) {
    const line = value.trim();
    if (!line) continue;

    const match = entryPattern.exec(line);
    const title = match?.[1].trim();
    const appInput = match?.[3];
    const steamAppId = appInput === undefined ? undefined : parseSteamAppId(appInput);
    if (!match || !title || title.length > 200 || keyInTitle.test(title) || (appInput !== undefined && steamAppId === undefined)) {
      invalidLines.push(index + 1);
      continue;
    }
    const entry = { title, titleKey: title.normalize('NFKC').toLowerCase().replace(/\s+/g, ' '), key: match[2].toUpperCase() };
    entries.push(steamAppId === undefined ? entry : { ...entry, steamAppId });
  }
  return { entries, invalidLines };
}

export function importSummary(
  counts: { added: number; duplicates: number },
  invalidLines: number[],
  preview = false,
) {
  const summary = `${counts.added} ${preview ? 'new' : 'added'}, ${counts.duplicates} duplicate(s), ${invalidLines.length} invalid line(s).`;
  if (!invalidLines.length) return summary;
  const listedLines = invalidLines.slice(0, 20).join(', ');
  return `${summary} Check line(s) ${listedLines}${invalidLines.length > 20 ? ', …' : ''}.`;
}
