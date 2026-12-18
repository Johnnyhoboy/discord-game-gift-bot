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

    const entry = parseInventoryLine(line);
    if (entry) entries.push(entry);
    else invalidLines.push(index + 1);
  }
  return { entries, invalidLines };
}

export function parseInventoryLine(line: string): InventoryEntry | undefined {
  const match = entryPattern.exec(line.trim());
  const title = match?.[1].trim();
  const appInput = match?.[3];
  const steamAppId = appInput === undefined ? undefined : parseSteamAppId(appInput);
  if (!match || !title || title.length > 200 || keyInTitle.test(title) || (appInput !== undefined && steamAppId === undefined)) {
    return undefined;
  }
  const entry = { title, titleKey: title.normalize('NFKC').toLowerCase().replace(/\s+/g, ' '), key: match[2].toUpperCase() };
  return steamAppId === undefined ? entry : { ...entry, steamAppId };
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
