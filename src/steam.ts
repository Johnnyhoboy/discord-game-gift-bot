const storeOrigin = 'https://store.steampowered.com';

export function parseSteamAppId(input: string) {
  const digits = /^\d+$/.test(input) ? input : steamPageId(input);
  if (digits === undefined) return undefined;
  const id = Number(digits);
  return isSteamAppId(id) ? id : undefined;
}

function steamPageId(input: string) {
  try {
    const url = new URL(input);
    if (url.origin === storeOrigin && !url.username && !url.password) {
      return /^\/app\/(\d+)(?:\/[^/]*)?\/?$/.exec(url.pathname)?.[1];
    }
  } catch {
    return undefined;
  }
}

function isSteamAppId(id: unknown): id is number {
  return typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= 0xffffffff;
}

export async function steamStoreLink(title: string, appId: number | null, request = fetch) {
  const id = appId ?? await findSteamAppId(title, request);
  if (id !== undefined) return { label: 'View on Steam', url: `${storeOrigin}/app/${id}/` };

  const search = new URL('/search/', storeOrigin);
  const characters = Array.from(title);
  do {
    search.searchParams.set('term', characters.join(''));
  } while (search.href.length > 512 && characters.pop() !== undefined);
  return { label: 'Search Steam', url: search.href };
}

async function findSteamAppId(title: string, request: typeof fetch) {
  const lookup = new URL('/api/storesearch/', storeOrigin);
  lookup.search = new URLSearchParams({ term: title, l: 'english', cc: 'US' }).toString();
  try {
    const response = await request(lookup, { signal: AbortSignal.timeout(800) });
    if (!response.ok) return undefined;
    const result: { items?: unknown } | null = await response.json();
    if (!Array.isArray(result?.items)) return undefined;

    const target = comparableTitle(title);
    const matches = new Set<number>();
    for (const item of result.items) {
      if (item?.type === 'app' && typeof item.name === 'string' && isSteamAppId(item.id) && comparableTitle(item.name) === target) {
        matches.add(item.id);
      }
    }
    if (matches.size === 1) return matches.values().next().value;
  } catch {
    return undefined;
  }
}

function comparableTitle(title: string) {
  return title.replace(/[®™]/g, '').normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
}
