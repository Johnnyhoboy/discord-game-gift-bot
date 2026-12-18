import { parseInventory, parseInventoryLine } from './inventory.ts';

type TextElement = { startIndex?: number; textRun?: { content?: string; textStyle?: { strikethrough?: boolean } } };
type Element = {
  paragraph?: { elements?: TextElement[] };
  table?: { tableRows?: { tableCells?: { content?: Element[] }[] }[] };
  tableOfContents?: { content?: Element[] };
};
type Body = { content?: Element[] };
type Tab = { tabProperties?: { tabId?: string }; documentTab?: { body?: Body }; childTabs?: Tab[] };
type Document = { body?: Body; tabs?: Tab[]; revisionId?: string };
type Segment = { text: string; startIndex?: number; crossedOut: boolean };
type Line = { segments: Segment[]; tabId?: string };
type Range = { startIndex: number; endIndex: number; tabId?: string };

let inventoryWork = Promise.resolve();

export function withGoogleInventory<T>(work: () => Promise<T>) {
  // Keep Doc edits and their corresponding SQLite updates in the same order.
  const next = inventoryWork.then(work);
  inventoryWork = next.then(() => undefined, () => undefined);
  return next;
}

async function docsClient(write = false) {
  const { GoogleAuth } = await import('google-auth-library');
  const scope = write ? 'documents' : 'documents.readonly';
  return new GoogleAuth({ scopes: [`https://www.googleapis.com/auth/${scope}`] }).getClient();
}

function documentUrl(documentId: string) {
  return `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}`;
}

async function fetchDocument(client: Awaited<ReturnType<typeof docsClient>>, documentId: string) {
  const { data } = await client.request<Document>({
    url: documentUrl(documentId),
    params: { includeTabsContent: true, suggestionsViewMode: 'PREVIEW_WITHOUT_SUGGESTIONS' },
    timeout: 15_000,
  });
  return data;
}

export async function readGoogleInventory(documentId: string) {
  return documentInventory(await fetchDocument(await docsClient(), documentId));
}

export function configuredGoogleDocId() {
  const id = process.env.GOOGLE_DOC_ID?.trim();
  return id && /^[A-Za-z0-9_-]+$/.test(id) ? id : undefined;
}

export function markGoogleDocClaims(documentId: string, claimedKeys: Set<string>) {
  return updateClaimMarks(documentId, claimedKeys, true);
}

export async function clearGoogleDocClaim(documentId: string, key: string) {
  return (await updateClaimMarks(documentId, new Set([key]), false)).has(key);
}

async function updateClaimMarks(documentId: string, targetKeys: Set<string>, strikethrough: boolean) {
  const client = await docsClient(true);
  const document = await fetchDocument(client, documentId);
  const { keys, requests } = planClaimMarks(document, targetKeys, strikethrough);
  if (requests.length) {
    if (!document.revisionId) throw new Error('Writable document revision unavailable');
    await client.request({
      url: `${documentUrl(documentId)}:batchUpdate`, method: 'POST', timeout: 15_000,
      data: { writeControl: { requiredRevisionId: document.revisionId }, requests },
    });
  }
  return keys;
}

export function documentInventory(document: Document) {
  const usedKeys = new Set<string>();
  const rows = documentLines(document).map(line => {
    const text = lineText(line);
    const entry = parseInventoryLine(text);
    if (entry && line.segments.some(segment => segment.crossedOut && segment.text.trim())) {
      usedKeys.add(entry.key);
    }
    return { text, entry };
  });
  let crossedOut = 0;
  const lines = rows.map(({ text, entry }) => {
    if (!entry || !usedKeys.has(entry.key)) return text;
    crossedOut++;
    return '';
  });
  return { ...parseInventory(lines.join('\n')), crossedOut };
}

export function planClaimMarks(document: Document, targetKeys: Set<string>, strikethrough = true) {
  const keys = new Set<string>();
  const unlocated = new Set<string>();
  const requests: { updateTextStyle: { range: Range; textStyle: { strikethrough: boolean }; fields: string } }[] = [];
  for (const line of documentLines(document)) {
    const entry = parseInventoryLine(lineText(line));
    if (!entry || !targetKeys.has(entry.key)) continue;
    if (line.segments.every(segment => !segment.text.trim() || segment.crossedOut === strikethrough)) {
      keys.add(entry.key);
      continue;
    }
    const first = line.segments[0];
    const last = line.segments.at(-1);
    if (first?.startIndex === undefined || last?.startIndex === undefined) {
      unlocated.add(entry.key);
      continue;
    }
    const range: Range = { startIndex: first.startIndex, endIndex: last.startIndex + last.text.length };
    if (line.tabId) range.tabId = line.tabId;
    requests.push({ updateTextStyle: { range, textStyle: { strikethrough }, fields: 'strikethrough' } });
    keys.add(entry.key);
  }
  for (const key of unlocated) keys.delete(key);
  if (!strikethrough && keys.size !== targetKeys.size) return { keys: new Set<string>(), requests: [] };
  return { keys, requests };
}

function lineText(line: Line) {
  return line.segments.map(segment => segment.text).join('');
}

function documentLines(document: Document) {
  return document.tabs?.length ? tabLines(document.tabs) : bodyLines(document.body?.content);
}

function tabLines(tabs: Tab[]): Line[] {
  return tabs.flatMap(tab => [
    ...bodyLines(tab.documentTab?.body?.content, tab.tabProperties?.tabId),
    ...tabLines(tab.childTabs ?? []),
  ]);
}

function bodyLines(elements: Element[] = [], tabId?: string): Line[] {
  return elements.flatMap(element => {
    if (element.paragraph) return paragraphLines(element.paragraph.elements ?? [], tabId);
    if (element.table) {
      return (element.table.tableRows ?? []).flatMap(row => row.tableCells ?? [])
        .flatMap(cell => bodyLines(cell.content, tabId));
    }
    return bodyLines(element.tableOfContents?.content, tabId);
  });
}

function paragraphLines(elements: TextElement[], tabId?: string) {
  const lines: Line[] = [];
  let segments: Segment[] = [];
  for (const { startIndex, textRun } of elements) {
    if (!textRun?.content) continue;
    let offset = 0;
    for (const [part, text] of textRun.content.split(/[\n\v]/).entries()) {
      if (part > 0) {
        lines.push({ segments, tabId });
        segments = [];
        offset++;
      }
      if (text) segments.push({
        text, startIndex: startIndex === undefined ? undefined : startIndex + offset,
        crossedOut: textRun.textStyle?.strikethrough === true,
      });
      offset += text.length;
    }
  }
  if (segments.length || lines.length === 0) lines.push({ segments, tabId });
  return lines;
}
