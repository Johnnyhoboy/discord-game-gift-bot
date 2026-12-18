type Element = {
  paragraph?: { elements?: { textRun?: { content?: string } }[] };
  table?: { tableRows?: { tableCells?: { content?: Element[] }[] }[] };
  tableOfContents?: { content?: Element[] };
};
type Body = { content?: Element[] };
type Tab = { documentTab?: { body?: Body }; childTabs?: Tab[] };
type Document = { body?: Body; tabs?: Tab[] };

export async function readGoogleDoc(documentId: string) {
  const { GoogleAuth } = await import('google-auth-library');
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/documents.readonly'] });
  const client = await auth.getClient();
  const { data } = await client.request<Document>({
    url: `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}`,
    params: { includeTabsContent: true, suggestionsViewMode: 'PREVIEW_WITHOUT_SUGGESTIONS' },
    timeout: 15_000,
  });
  return documentText(data);
}

export function documentText(document: Document) {
  return document.tabs?.length ? tabText(document.tabs) : bodyText(document.body?.content);
}

function tabText(tabs: Tab[]): string {
  return tabs.map(tab => [bodyText(tab.documentTab?.body?.content), tabText(tab.childTabs ?? [])]
    .filter(Boolean).join('\n')).join('\n');
}

function bodyText(elements: Element[] = []): string {
  return elements.map(element => {
    if (element.paragraph) {
      return (element.paragraph.elements ?? []).map(part => part.textRun?.content ?? '').join('').replace(/\n$/, '');
    }
    if (element.table) {
      return (element.table.tableRows ?? []).flatMap(row => row.tableCells ?? [])
        .map(cell => bodyText(cell.content)).join('\n');
    }
    return bodyText(element.tableOfContents?.content);
  }).join('\n');
}
