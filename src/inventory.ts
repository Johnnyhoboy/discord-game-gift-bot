import { parseSteamAppId } from './steam.ts';

export type InventoryEntry = { title: string; titleKey: string; key: string; steamAppId?: number };

const keyGroups = String.raw`[A-Za-z0-9]{5}(?:[-\u2010-\u2015\u2212][A-Za-z0-9]{5}){2}`;
const entryPattern = new RegExp(String.raw`^(.+?)(?:\s*[:：]\s*|\s+)(${keyGroups})(?:\s*\|\s*(.+))?$`, 'u');
const keyInTitle = new RegExp(String.raw`\b${keyGroups}\b`, 'u');
const nonSteamPlatform = /\(\s*(?:via|on|for)\s+(?:Rockstar(?: Games)? Launcher|GOG(?:\.com)?|Epic Games(?: Store)?|EA App|Origin|Ubisoft Connect|Xbox|PlayStation|Microsoft Store)\s*\)/iu;
const smallWords = new Set(['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'vs', 'with']);
const uppercaseWords = new Set([
  'AI', 'AR', 'ATOM', 'DLC', 'DX', 'EA', 'FIFA', 'FPS', 'GOTY', 'GTA', 'HD', 'HDR', 'MMO', 'MMORPG', 'NBA',
  'NFL', 'NHL', 'RPG', 'RTS', 'UFC', 'VR', 'WWE', 'XCOM',
  'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII', 'XIII', 'XIV', 'XV', 'XVI', 'XVII', 'XVIII', 'XIX', 'XX',
]);

export function normalizeTitle(title: string) {
  return title.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}

export function parseInventory(text: string) {
  const entries: InventoryEntry[] = [];
  const invalidLines: number[] = [];
  const otherPlatformLines: number[] = [];
  for (const [index, value] of text.split(/\r\n|[\r\n\v]/).entries()) {
    const line = value.trim();
    if (!line) continue;

    const entry = parseInventoryLine(line);
    if (entry) entries.push(entry);
    else if (nonSteamPlatform.test(line)) otherPlatformLines.push(index + 1);
    else invalidLines.push(index + 1);
  }
  return { entries, invalidLines, otherPlatformLines };
}

export function parseInventoryLine(line: string): InventoryEntry | undefined {
  const match = entryPattern.exec(line.trim());
  const title = match?.[1].trim();
  const appInput = match?.[3];
  const steamAppId = appInput === undefined ? undefined : parseSteamAppId(appInput);
  if (!match || !title || title.length > 200 || keyInTitle.test(title) || nonSteamPlatform.test(title) ||
      (appInput !== undefined && steamAppId === undefined)) {
    return undefined;
  }
  const entry = {
    title: displayTitle(title),
    titleKey: normalizeTitle(title),
    key: match[2].replace(/[\u2010-\u2015\u2212]/g, '-').toUpperCase(),
  };
  return steamAppId === undefined ? entry : { ...entry, steamAppId };
}

function displayTitle(title: string) {
  if (title !== title.toUpperCase() || title === title.toLowerCase()) return title;
  return title.replace(/\p{L}[\p{L}\p{M}\p{N}]*(?:['’][\p{L}\p{M}]+)*/gu, (word, index: number) => {
    if (uppercaseWords.has(word)) return word;
    const lower = word.toLowerCase();
    const before = title.slice(0, index);
    const after = title.slice(index + word.length);
    const beginsSection = !/\p{L}/u.test(before) || /[:：!?–—]\s*$/.test(before);
    if (!beginsSection && /\p{L}/u.test(after) && smallWords.has(lower)) return lower;
    return lower.replace(/^\p{L}/u, letter => letter.toUpperCase());
  });
}

export function importSummary(
  counts: { added: number; duplicates: number },
  invalidLines: number[],
  preview = false,
  otherPlatformLines: number[] = [],
) {
  const otherPlatforms = otherPlatformLines.length ? ` ${otherPlatformLines.length} non-Steam line(s) skipped.` : '';
  const summary = `${counts.added} ${preview ? 'new' : 'added'}, ${counts.duplicates} duplicate(s), ${invalidLines.length} invalid line(s).${otherPlatforms}`;
  if (!invalidLines.length) return summary;
  const listedLines = invalidLines.slice(0, 20).join(', ');
  return `${summary} Check line(s) ${listedLines}${invalidLines.length > 20 ? ', …' : ''}.`;
}
