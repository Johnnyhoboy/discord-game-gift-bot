import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { documentInventory, planClaimMarks } from '../src/google-doc.ts';
import { parseInventory } from '../src/inventory.ts';
import { steamStoreLink } from '../src/steam.ts';
import { GiveawayStore, HOUR } from '../src/store.ts';

const guild = 'test-guild';
const now = 100 * HOUR;
const inventory = parseInventory(readFileSync(new URL('../examples/dummy-keys.txt', import.meta.url), 'utf8'));

test('the example contains fifteen distinct dummy keys and Steam store IDs', () => {
  assert.deepEqual(inventory.invalidLines, []);
  assert.equal(inventory.entries.length, 15);
  assert.equal(new Set(inventory.entries.map(entry => entry.key)).size, 15);
  assert.equal(new Set(inventory.entries.map(entry => entry.steamAppId)).size, 15);
  assert.ok(inventory.entries.every(entry => entry.steamAppId));
  assert.ok(inventory.entries.every(entry => entry.key.startsWith('DUMMY-')));
});

test('imports accept a Steam App ID or store URL and reject other links', () => {
  const parsed = parseInventory([
    'Hollow Knight: Silksong : DUMMY-AAAAA-BBBBB | 1030300',
    'Stardew Valley : DUMMY-CCCCC-DDDDD | https://store.steampowered.com/app/413150/Stardew_Valley/?utm_source=test',
    'Bad domain : DUMMY-EEEEE-FFFFF | https://example.com/app/123/',
    'Invalid ID : DUMMY-XXXXX-YYYYY | 4294967296',
  ].join('\n'));
  assert.deepEqual(parsed.entries.map(({ title, steamAppId }) => [title, steamAppId]), [
    ['Hollow Knight: Silksong', 1030300], ['Stardew Valley', 413150],
  ]);
  assert.deepEqual(parsed.invalidLines, [3, 4]);
});

test('title lookup links to an unambiguous Steam match and otherwise opens the search', async () => {
  const explicit = await steamStoreLink('Stardew Valley', 413150, async () => assert.fail('Explicit App IDs need no lookup'));
  assert.deepEqual(explicit, { label: 'View on Steam', url: 'https://store.steampowered.com/app/413150/' });

  const match = await steamStoreLink('Stardew Valley', null, async request => {
    assert.ok(request instanceof URL);
    assert.equal(request.searchParams.get('term'), 'Stardew Valley');
    return Response.json({ items: [
      { id: 440820, name: 'Stardew Valley Soundtrack', type: 'app' },
      { id: 413150, name: 'Stardew Valley', type: 'app' },
    ] });
  });
  assert.deepEqual(match, explicit);

  const ambiguous = await steamStoreLink('Stardew Valley', null, async () => Response.json({ items: [
    { id: 1, name: 'Stardew Valley', type: 'app' }, { id: 2, name: 'Stardew Valley', type: 'app' },
  ] }));
  assert.deepEqual(ambiguous, { label: 'Search Steam', url: 'https://store.steampowered.com/search/?term=Stardew+Valley' });
  const offline = await steamStoreLink('世界'.repeat(100), null, async () => { throw new Error('offline'); });
  assert.equal(offline.label, 'Search Steam');
  assert.ok(offline.url.length <= 512);
});

test('adding Steam App IDs migrates existing inventory without losing its original entries', t => {
  const dir = mkdtempSync(join(tmpdir(), 'game-gift-migrate-'));
  const path = join(dir, 'giveaway.sqlite');
  t.after(() => rmSync(dir, { recursive: true }));
  const original = new DatabaseSync(path);
  original.exec(`
    CREATE TABLE inventory (id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, title TEXT NOT NULL,
      title_key TEXT NOT NULL, steam_key TEXT NOT NULL UNIQUE) STRICT;
    INSERT INTO inventory (guild_id, title, title_key, steam_key)
      VALUES ('test-guild', 'Old Game', 'old game', 'DUMMY-AAAAA-BBBBB');
  `);
  original.close();

  const store = new GiveawayStore(path);
  try {
    const old = store.roll(guild, 'first-member', now);
    assert.equal(old.kind, 'offer');
    assert.equal(old.offer.title, 'Old Game');
    assert.equal(old.offer.steamAppId, null);
    store.importInventory(guild, inventory.entries.slice(0, 1));
    const next = store.roll(guild, 'second-member', now);
    assert.equal(next.kind, 'offer');
    assert.equal(next.offer.steamAppId, inventory.entries[0].steamAppId);
  } finally {
    store.close();
  }
});

test('legacy 15-minute settings migrate once and other durations are preserved', t => {
  const dir = mkdtempSync(join(tmpdir(), 'game-gift-timer-'));
  const path = join(dir, 'giveaway.sqlite');
  t.after(() => rmSync(dir, { recursive: true }));
  const original = new DatabaseSync(path);
  original.exec(`
    CREATE TABLE settings (
      guild_id TEXT PRIMARY KEY,
      role_id TEXT,
      cooldown_hours INTEGER NOT NULL DEFAULT 168,
      offer_minutes INTEGER NOT NULL DEFAULT 15,
      reroll_limit INTEGER NOT NULL DEFAULT 1,
      paused INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    INSERT INTO settings (guild_id) VALUES ('test-guild');
    INSERT INTO settings (guild_id, offer_minutes) VALUES ('custom-guild', 30);
  `);
  original.close();

  const store = new GiveawayStore(path);
  try {
    assert.equal(store.settings(guild).offerMinutes, 5);
    assert.equal(store.settings('custom-guild').offerMinutes, 30);
    store.updateSettings(guild, { offerMinutes: 15 });
  } finally {
    store.close();
  }

  const restarted = new GiveawayStore(path);
  try {
    assert.equal(restarted.settings(guild).offerMinutes, 15);
  } finally {
    restarted.close();
  }
});

test('inventory parsing handles colons, case, blank lines and rejects invalid rows', () => {
  const parsed = parseInventory('\uFEFFCopper Canyon: Night Shift : dummy-aaaaa-bbbbb\r\n\r\nbad\r\nDUMMY-CCCCC-DDDDD : DUMMY-EEEEE-FFFFF');
  assert.deepEqual(parsed, {
    entries: [{ title: 'Copper Canyon: Night Shift', titleKey: 'copper canyon: night shift', key: 'DUMMY-AAAAA-BBBBB' }],
    invalidLines: [3, 4],
    otherPlatformLines: [],
  });
});

test('inventory handles missing colons, smart punctuation and uppercase titles without importing other platforms', () => {
  const parsed = parseInventory([
    'WHAT THE CAR? DUMMY-AAAAA-BBBBB',
    'THE BARD’S TALE IV: BARROWS DEEP： DUMMY‑CCCCC‑DDDDD',
    'ÉTÉ & ATOM RPG: DUMMY-EEEEE-FFFFF',
    'NieR:Automata™ : DUMMY-GGGGG-HHHHH',
    'Example Game (via Rockstar Launcher): AAAA-BBBB-CCCC-DDDD',
    'Other Game (via GOG): DUMMY-XXXXX-YYYYY',
  ].join('\n'));
  assert.deepEqual(parsed.entries.map(entry => entry.title), [
    'What the Car?', 'The Bard’s Tale IV: Barrows Deep', 'Été & ATOM RPG', 'NieR:Automata™',
  ]);
  assert.equal(parsed.entries[1].key, 'DUMMY-CCCCC-DDDDD');
  assert.deepEqual(parsed.invalidLines, []);
  assert.deepEqual(parsed.otherPlatformLines, [5, 6]);
});

test('Google Doc extraction joins formatted runs before parsing and includes child tabs', () => {
  const parsed = documentInventory({ tabs: [{
    documentTab: { body: { content: [{ paragraph: { elements: [
      { textRun: { content: 'Clockwork' } }, { textRun: { content: ' Orchard : DUMMY-AAAAA-BBBBB\n' } },
    ] } }] } },
    childTabs: [{ documentTab: { body: { content: [{ paragraph: { elements: [
      { textRun: { content: 'Marble Harbor : DUMMY-CCCCC-DDDDD\n' } },
    ] } }] } } }],
  }] });
  assert.deepEqual(parsed.entries.map(entry => entry.title), ['Clockwork Orchard', 'Marble Harbor']);
});

test('Doc imports skip used keys and duplicates of those keys across tabs', () => {
  const crossed = { textRun: { content: 'Clockwork Orchard', textStyle: { strikethrough: true } } };
  const parsed = documentInventory({ tabs: [
    { documentTab: { body: { content: [{ paragraph: { elements: [crossed, { textRun: { content: ' : DUMMY-AAAAA-BBBBB\n' } }] } }] } } },
    { documentTab: { body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Copy : DUMMY-AAAAA-BBBBB\nMarble Harbor : DUMMY-CCCCC-DDDDD\ninvalid\n' } }] } }] } } },
  ] });
  assert.deepEqual(parsed.entries.map(entry => entry.key), ['DUMMY-CCCCC-DDDDD']);
  assert.deepEqual(parsed.invalidLines, [4]);
  assert.equal(parsed.crossedOut, 2);
});

test('Google Docs soft breaks import each game and preserve individual marking ranges', () => {
  const first = 'Aragami: DUMMY-AAAAA-BBBBB';
  const second = 'CRIME BOSS: ROCKAY CITY: DUMMY-CCCCC-DDDDD';
  const third = 'Aragami 2: DUMMY-EEEEE-FFFFF';
  const doc = { body: { content: [{ paragraph: { elements: [
    { startIndex: 1, textRun: { content: `${first}\v${second}\v${third}\n` } },
  ] } }] } };
  assert.deepEqual(documentInventory(doc).entries.map(entry => entry.title), ['Aragami', 'Crime Boss: Rockay City', 'Aragami 2']);
  const marked = planClaimMarks(doc, new Set(['DUMMY-CCCCC-DDDDD']));
  assert.deepEqual(marked.requests.map(request => request.updateTextStyle.range), [
    { startIndex: first.length + 2, endIndex: first.length + 2 + second.length },
  ]);
});

test('claim marking targets only matching Doc lines in their tabs and preserves other formatting', () => {
  const first = '🎉 Clockwork Orchard';
  const second = ' : DUMMY-AAAAA-BBBBB';
  const { keys, requests } = planClaimMarks({ tabs: [
    { tabProperties: { tabId: 'main' }, documentTab: { body: { content: [{ paragraph: { elements: [
      { startIndex: 1, textRun: { content: 'Available : DUMMY-CCCCC-DDDDD\n' } },
    ] } }] } }, childTabs: [
      { tabProperties: { tabId: 'games' }, documentTab: { body: { content: [{ paragraph: { elements: [
        { startIndex: 4, textRun: { content: first } },
        { startIndex: 4 + first.length, textRun: { content: second + '\nAlready marked : DUMMY-EEEEE-FFFFF\n', textStyle: { strikethrough: true } } },
      ] } }] } } },
    ] },
  ] }, new Set(['DUMMY-AAAAA-BBBBB', 'DUMMY-EEEEE-FFFFF', 'DUMMY-GGGGG-HHHHH']));
  assert.deepEqual([...keys], ['DUMMY-AAAAA-BBBBB', 'DUMMY-EEEEE-FFFFF']);
  assert.deepEqual(requests, [{
    updateTextStyle: {
      range: { startIndex: 4, endIndex: 4 + first.length + second.length, tabId: 'games' },
      textStyle: { strikethrough: true }, fields: 'strikethrough',
    },
  }]);
});

test('only accepted Doc inventory is queued for marking and preview never changes provenance', t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  const docId = 'working-copy';
  const [first, second] = inventory.entries;
  store.importInventory(guild, [first]);
  const offer = store.roll(guild, 'player', now);
  assert.equal(offer.kind, 'offer');
  assert.equal(store.act(guild, 'player', offer.offer.id, 0, 'accept', now).kind, 'accepted');

  store.importInventory(guild, [first, second], true, docId);
  assert.deepEqual(store.pendingGoogleDocClaims(guild, docId), []);
  store.importInventory(guild, [first, second], false, docId);
  const [pending] = store.pendingGoogleDocClaims(guild, docId);
  assert.deepEqual(store.pendingGoogleDocClaims(guild, docId).map(claim => claim.key), [first.key]);
  assert.deepEqual(store.pendingGoogleDocClaims('another-guild', docId), []);
  store.finishGoogleDocClaims('different-doc', [pending.id]);
  assert.equal(store.pendingGoogleDocClaims(guild, docId).length, 1);
  store.finishGoogleDocClaims(docId, [pending.id]);
  store.importInventory(guild, [first], false, docId);
  assert.deepEqual(store.pendingGoogleDocClaims(guild, docId), []);
});

test('restoring a Doc claim waits for delivery, verifies provenance, and requeues future marks', t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  const documentId = 'working-copy';
  const [entry] = inventory.entries;
  store.importInventory(guild, [entry], false, documentId);
  const roll = store.roll(guild, 'player', now);
  assert.equal(roll.kind, 'offer');
  const claimId = roll.offer.id;
  assert.equal(store.act(guild, 'player', claimId, 0, 'accept', now).kind, 'accepted');
  assert.equal(store.restoreClaim(guild, 'another-player', claimId).kind, 'missing');
  const delivery = store.claimDelivery(guild, 'player', claimId, now);
  assert.ok(delivery);
  assert.equal(store.restoreClaim(guild, 'player', claimId).kind, 'delivering');
  store.finishDelivery(delivery, true);

  const [pending] = store.pendingGoogleDocClaims(guild, documentId);
  store.finishGoogleDocClaims(documentId, [pending.id]);
  assert.equal(store.restoreClaim(guild, 'player', claimId).kind, 'needs-doc');
  const verifiedDoc = { documentId, key: entry.key };
  assert.equal(store.restoreClaim(guild, 'player', claimId, verifiedDoc).kind, 'restored');
  assert.equal(store.restoreClaim(guild, 'player', claimId, verifiedDoc).kind, 'missing');
  assert.equal(store.roll(guild, 'player', now + 1).kind, 'cooldown');
  assert.deepEqual(store.pendingGoogleDocClaims(guild, documentId), []);

  const next = store.roll(guild, 'another-player', now + 1);
  assert.equal(next.kind, 'offer');
  assert.equal(store.act(guild, 'another-player', next.offer.id, 0, 'accept', now + 1).kind, 'accepted');
  assert.deepEqual(store.pendingGoogleDocClaims(guild, documentId), [pending]);
});

test('removing a strikethrough requires a safe range for every matching crossed-out copy', () => {
  const key = 'DUMMY-AAAAA-BBBBB';
  const content = `Example : ${key}\n`;
  const textRun = { content, textStyle: { strikethrough: true } };
  const document = { body: { content: [
    { paragraph: { elements: [{ startIndex: 1, textRun }] } },
    { paragraph: { elements: [{ textRun }] } },
  ] } };
  assert.deepEqual(planClaimMarks(document, new Set([key]), false), { keys: new Set(), requests: [] });
});

test('preview and repeat imports deduplicate by key and preserve claimed inventory', t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  const entry = inventory.entries[0];
  assert.deepEqual(store.importInventory(guild, [entry, entry], true), { added: 1, duplicates: 1 });
  assert.equal(store.counts(guild, now).available, 0);
  assert.deepEqual(store.importInventory(guild, [entry]), { added: 1, duplicates: 0 });
  const roll = store.roll(guild, 'player', now);
  assert.equal(roll.kind, 'offer');
  assert.equal(store.act(guild, 'player', roll.offer.id, 0, 'accept', now).kind, 'accepted');
  assert.deepEqual(store.importInventory(guild, [{ ...entry, title: 'Renamed' }]), { added: 0, duplicates: 1 });
  assert.deepEqual({ ...store.counts(guild, now) }, { available: 0, reserved: 0, claimed: 1, pending: 1 });
});

test('several rerolls draw distinct titles, preserve the expiration, and reject old buttons', t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.updateSettings(guild, { rerollLimit: 3 });
  store.importInventory(guild, inventory.entries);
  const first = store.roll(guild, 'player', now);
  assert.equal(first.kind, 'offer');
  assert.deepEqual(store.roll(guild, 'player', now + 1), { kind: 'existing', offer: first.offer });
  assert.equal(store.act(guild, 'someone-else', first.offer.id, 0, 'accept', now).kind, 'stale');
  const titles = new Set([first.offer.title]);
  for (let version = 0; version < 3; version++) {
    const roll = store.act(guild, 'player', first.offer.id, version, 'reroll', now + version);
    assert.equal(roll.kind, 'offer');
    titles.add(roll.offer.title);
    assert.equal(roll.offer.expiresAt, first.offer.expiresAt);
    assert.equal(store.act(guild, 'player', first.offer.id, version, 'accept', now).kind, 'stale');
  }
  assert.equal(titles.size, 4);
  assert.equal(store.act(guild, 'player', first.offer.id, 3, 'reroll', now).kind, 'limit');
  assert.equal(store.counts(guild, now).reserved, 1);
  assert.equal(store.act(guild, 'player', first.offer.id, 3, 'accept', now).kind, 'accepted');
  assert.equal(store.act(guild, 'player', first.offer.id, 3, 'accept', now).kind, 'stale');
});

test('no alternate title preserves the offer, even with multiple copies of its game', t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  const { entries } = parseInventory('Same Game : DUMMY-AAAAA-BBBBB\nsame game : DUMMY-CCCCC-DDDDD');
  store.importInventory(guild, entries);
  const first = store.roll(guild, 'player', now);
  assert.equal(first.kind, 'offer');
  assert.equal(store.act(guild, 'player', first.offer.id, 0, 'reroll', now).kind, 'no-alternative');
  assert.deepEqual(store.roll(guild, 'player', now), { kind: 'existing', offer: first.offer });
});

test('one key cannot be reserved twice, and expiring an offer keeps its cooldown', t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.importInventory(guild, inventory.entries.slice(0, 1));
  const roll = store.roll(guild, 'first', now);
  assert.equal(roll.kind, 'offer');
  assert.equal(store.roll(guild, 'second', now).kind, 'empty');
  assert.deepEqual(store.roll(guild, 'first', roll.offer.expiresAt), { kind: 'cooldown', nextRollAt: now + 168 * HOUR, claimed: false });
  assert.equal(store.act(guild, 'first', roll.offer.id, 0, 'accept', roll.offer.expiresAt).kind, 'stale');
  assert.equal(store.roll(guild, 'second', roll.offer.expiresAt).kind, 'offer');
});

test('cancel returns the key and preserves the weekly allowance and reroll limit when reopening', t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.importInventory(guild, inventory.entries.slice(0, 2));
  const first = store.roll(guild, 'player', now);
  assert.equal(first.kind, 'offer');
  const rerolled = store.act(guild, 'player', first.offer.id, 0, 'reroll', now);
  assert.equal(rerolled.kind, 'offer');
  assert.deepEqual(store.act(guild, 'player', first.offer.id, 1, 'cancel', now), {
    kind: 'cancelled', title: rerolled.offer.title, rerollsRemaining: 0, nextRollAt: now + 168 * HOUR,
  });
  assert.deepEqual({ ...store.counts(guild, now) }, { available: 2, reserved: 0, claimed: 0, pending: 0 });

  const resumed = store.roll(guild, 'player', now + HOUR);
  assert.equal(resumed.kind, 'offer');
  assert.notEqual(resumed.offer.id, first.offer.id);
  assert.equal(resumed.offer.title, rerolled.offer.title);
  assert.equal(resumed.offer.rerollsUsed, 1);
  assert.equal(resumed.offer.expiresAt, now + HOUR + 5 * 60_000);
  assert.equal(store.act(guild, 'player', first.offer.id, 1, 'accept', now + HOUR).kind, 'stale');
  assert.equal(store.act(guild, 'player', resumed.offer.id, 1, 'reroll', now + HOUR).kind, 'limit');
  assert.equal(store.act(guild, 'player', resumed.offer.id, 1, 'accept', now + HOUR).kind, 'accepted');
  assert.deepEqual(store.roll(guild, 'player', now + HOUR), { kind: 'cooldown', nextRollAt: now + 168 * HOUR, claimed: true });
});

test('a member can still resume and claim if another member takes the returned key', t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.importInventory(guild, inventory.entries.slice(0, 1));
  const first = store.roll(guild, 'player', now);
  assert.equal(first.kind, 'offer');
  assert.equal(store.act(guild, 'other', first.offer.id, 0, 'cancel', now).kind, 'stale');
  assert.equal(store.act(guild, 'player', first.offer.id, 0, 'cancel', now).kind, 'cancelled');
  const other = store.roll(guild, 'other', now);
  assert.equal(other.kind, 'offer');
  assert.equal(other.offer.title, first.offer.title);
  assert.equal(store.act(guild, 'other', other.offer.id, 0, 'accept', now).kind, 'accepted');
  assert.equal(store.roll(guild, 'player', now).kind, 'empty');

  store.importInventory(guild, inventory.entries.slice(1, 2));
  const resumed = store.roll(guild, 'player', now);
  assert.equal(resumed.kind, 'offer');
  assert.notEqual(resumed.offer.title, first.offer.title);
  assert.equal(resumed.offer.rerollsUsed, 0);
  assert.equal(store.act(guild, 'player', resumed.offer.id, 0, 'accept', now).kind, 'accepted');
});

test('reset clears only the selected member’s cooldown and preserves claims and pending DMs', t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.importInventory(guild, inventory.entries.slice(0, 3));
  const first = store.roll(guild, 'first', now);
  assert.equal(first.kind, 'offer');
  assert.equal(store.act(guild, 'first', first.offer.id, 0, 'accept', now).kind, 'accepted');
  const second = store.roll(guild, 'second', now);
  assert.equal(second.kind, 'offer');
  assert.equal(store.act(guild, 'second', second.offer.id, 0, 'accept', now).kind, 'accepted');

  store.resetMemberRoll(guild, 'first', now + 1);
  assert.deepEqual(store.roll(guild, 'second', now + 1), { kind: 'cooldown', nextRollAt: now + 168 * HOUR, claimed: true });
  const fresh = store.roll(guild, 'first', now + 1);
  assert.equal(fresh.kind, 'offer');
  assert.notEqual(fresh.offer.id, first.offer.id);
  assert.deepEqual({ ...store.counts(guild, now + 1) }, { available: 0, reserved: 1, claimed: 2, pending: 2 });
  assert.equal(store.claimDelivery(guild, 'first', null, now + 1)?.id, first.offer.id);
});

test('settings, claims, and blocked delivery retries survive restarts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'game-gift-test-'));
  const db = join(dir, 'giveaway.sqlite');
  t.after(() => rmSync(dir, { recursive: true }));
  let store = new GiveawayStore(db);
  try {
    store.updateSettings(guild, { roleId: 'friends', rerollLimit: 0 });
    store.importInventory(guild, inventory.entries.slice(0, 1));
    const roll = store.roll(guild, 'player', now);
    assert.equal(roll.kind, 'offer');
    assert.equal(store.act(guild, 'player', roll.offer.id, 0, 'reroll', now).kind, 'limit');
    assert.equal(store.act(guild, 'player', roll.offer.id, 0, 'accept', now).kind, 'accepted');
    const initialDelivery = store.claimDelivery(guild, 'player', roll.offer.id, now);
    assert.ok(initialDelivery);
    assert.equal(store.claimDelivery(guild, 'player', roll.offer.id, now), undefined);
    store.finishDelivery(initialDelivery, false);
    store.close();

    store = new GiveawayStore(db);
    assert.equal(store.settings(guild).roleId, 'friends');
    assert.equal(store.claimDelivery(guild, 'someone-else', roll.offer.id, now), undefined);
    const retry = store.claimDelivery(guild, 'player', null, now);
    assert.ok(retry);
    assert.equal(retry.key, initialDelivery.key);
    assert.equal(retry.id, initialDelivery.id);
    store.finishDelivery(retry, true);
    assert.equal(store.claimDelivery(guild, 'player', null, now), undefined);
    assert.equal(store.roll(guild, 'second', now).kind, 'empty');
  } finally {
    store.close();
  }
});
