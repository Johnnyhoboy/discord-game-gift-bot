import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ComponentType, MessageFlags, PermissionFlagsBits } from 'discord.js';
import type { Interaction } from 'discord.js';
import { GoogleAuth } from 'google-auth-library';
import { commands } from '../src/commands.ts';
import { handleInteraction } from '../src/giveaway.ts';
import { GiveawayStore, HOUR } from '../src/store.ts';

const guildId = 'test-guild';
const channelId = 'giveaway-channel';
const roleId = 'giveaway-role';
const key = 'DUMMY-AAAAA-BBBBB';
const dmError = 'I couldn’t send your DM. Check your Discord DM settings, then use `/mains-role retry-dm` to try again.';

test('Discord command definitions and the admin key form serialize', async t => {
  useGoogleDoc(t);
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  const [roll, delivery, admin] = commands.map(command => command.toJSON());
  assert.deepEqual([roll.name, delivery.name, admin.name], ['mains-roll', 'mains-role', 'gift-bot-admin']);
  assert.deepEqual(roll.options, []);
  assert.deepEqual(delivery.options?.map(option => option.name), ['retry-dm']);
  assert.equal(admin.default_member_permissions, PermissionFlagsBits.Administrator.toString());
  assert.deepEqual(admin.options?.map(option => option.name), ['configure', 'add-keys', 'inventory', 'reset', 'restore-key', 'sync-doc']);

  const { interaction, output } = mockInteraction({ commandName: 'gift-bot-admin', subcommand: 'add-keys', admin: true });
  await handleInteraction(interaction, store, guildId);
  const modal = output.join('\n');
  assert.match(modal, /giveaway-admin:add-keys/);
  assert.match(modal, new RegExp(`"type":${ComponentType.Label}`));

  const submit = mockInteraction({ modalId: 'giveaway-admin:add-keys', admin: true, input: `Clockwork Orchard : ${key}` });
  const audit: object[] = [];
  await handleInteraction(submit.interaction, store, guildId, record => audit.push(record));
  assert.ok(submit.output.join().includes('1 added'));
  assert.ok(!submit.output.join().includes(key));
  assert.deepEqual(audit, [{
    event: 'giveaway-audit', action: '/gift-bot-admin add-keys submit', userId: 'player',
    interactionId: 'test-interaction', channelId, outcome: 'imported', added: 1, duplicates: 0,
  }]);
});

test('add-keys saves only new rows, recovers from an interrupted Doc write, and links keys for claim marking', async t => {
  const documentId = 'working-copy';
  useGoogleDoc(t, documentId);
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());

  const previousKey = 'DUMMY-00000-11111';
  const usedKey = 'DUMMY-22222-33333';
  const existingKey = 'DUMMY-44444-55555';
  const newTitle = 'Café 🎉';
  const newRow = `${newTitle} : ${key} | 413150`;
  const usedRow = `Already used : ${usedKey}\n`;
  store.importInventory(guildId, [{ title: 'Already claimed', titleKey: 'already claimed', key: previousKey }]);
  const previous = store.roll(guildId, 'other-player');
  assert.equal(previous.kind, 'offer');
  assert.equal(store.act(guildId, 'other-player', previous.offer.id, 0, 'accept').kind, 'accepted');

  const startIndex = usedRow.length + 1;
  const writes: unknown[] = [];
  t.mock.method(GoogleAuth.prototype, 'getClient', async () => ({
    async request({ method, data }: { method?: string; data?: unknown }) {
      if (method === 'POST') {
        writes.push(data);
        throw new Error('The Doc committed the edit, but the response was lost.');
      }
      return { data: { revisionId: 'test-revision', tabs: [
        { tabProperties: { tabId: 'main' }, documentTab: { body: { content: [
          { endIndex: startIndex, paragraph: { elements: [{ textRun: { content: usedRow, textStyle: { strikethrough: true } } }] } },
          ...(writes.length ? [{ paragraph: { elements: [{ textRun: { content: `${newRow}\n` } }] } }] : []),
        ] } } },
        { tabProperties: { tabId: 'other' }, documentTab: { body: { content: [
          { paragraph: { elements: [{ textRun: { content: `Marble Harbor : ${existingKey}\n` } }] } },
        ] } } },
      ] } };
    },
  }));

  const input = [newRow, newRow, `Duplicate : ${previousKey}`, `Used : ${usedKey}`, `Duplicate : ${existingKey}`, 'broken row'].join('\n');
  const submission = { modalId: 'giveaway-admin:add-keys', admin: true, input };
  const failed = mockInteraction(submission);
  await handleInteraction(failed.interaction, store, guildId);
  assert.match(failed.output[1], /couldn’t confirm the Google Doc update/);
  assert.equal(store.counts(guildId).available, 0);
  assert.deepEqual(writes, [{
    writeControl: { requiredRevisionId: 'test-revision' },
    requests: [
      { insertText: { endOfSegmentLocation: { tabId: 'main' }, text: `\n${newRow}` } },
      { updateTextStyle: {
        range: { startIndex, endIndex: startIndex + newRow.length, tabId: 'main' },
        textStyle: { strikethrough: false }, fields: 'strikethrough',
      } },
    ],
  }]);

  const retried = mockInteraction(submission);
  const audit: object[] = [];
  await handleInteraction(retried.interaction, store, guildId, record => audit.push(record));
  assert.equal(JSON.parse(retried.output[0]).flags, MessageFlags.Ephemeral);
  assert.match(retried.output[1], /2 added, 2 duplicate\(s\), 1 invalid line\(s\).*0 new row\(s\).*1 key\(s\) marked used/);
  assert.equal(writes.length, 1);
  for (const code of [key, previousKey, usedKey, existingKey]) {
    assert.equal(retried.output.join().includes(code), false);
    assert.equal(JSON.stringify(audit).includes(code), false);
  }

  for (const member of ['first-player', 'second-player']) {
    const rolled = store.roll(guildId, member);
    assert.equal(rolled.kind, 'offer');
    if (rolled.offer.title === newTitle) assert.equal(rolled.offer.steamAppId, 413150);
    assert.equal(store.act(guildId, member, rolled.offer.id, 0, 'accept').kind, 'accepted');
  }
  assert.deepEqual(new Set(store.pendingGoogleDocClaims(guildId, documentId).map(claim => claim.key)), new Set([key, existingKey]));
});

test('offers are private and acceptance posts one key-free announcement even with DMs blocked', async t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.updateSettings(guildId, { roleId });
  store.importInventory(guildId, [{ title: 'Stardew Valley', titleKey: 'stardew valley', key, steamAppId: 413150 }]);

  const denied = mockInteraction({ roles: [] });
  await handleInteraction(denied.interaction, store, guildId);
  assert.match(denied.output.join(), /need the/);

  const rolled = mockInteraction();
  const reveal = handleInteraction(rolled.interaction, store, guildId);
  assert.deepEqual(rolled.output.map(value => JSON.parse(value)), [{
    content: 'Generating.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, components: [],
  }]);
  await reveal;
  assert.deepEqual(rolled.output.slice(1, -1).map(value => JSON.parse(value).content), ['Generating..', 'Generating...']);
  assert.ok(rolled.output.join().includes('You have rolled:\\n__**Stardew Valley**__ 🎉\\nThis offer expires <t:'));
  assert.match(JSON.parse(rolled.output.at(-1) ?? '{}').content,
    /This offer expires <t:\d+:R>\.\nOnce you hit accept, this Steam key is removed, so please use it wisely\.\n/);
  assert.ok(rolled.output.join().includes('https://store.steampowered.com/app/413150/'));
  assert.ok(rolled.output.join().includes('View on Steam'));
  assert.ok(rolled.output.join().includes('giveaway:cancel:'));
  assert.ok(rolled.output.join().includes(`"flags":${MessageFlags.Ephemeral}`));
  assert.ok(!rolled.output.join().includes(key));
  assert.deepEqual(rolled.channelPosts, []);
  const buttonId = /giveaway:accept:\d+:\d+/.exec(rolled.output.join())?.[0];
  assert.ok(buttonId);

  const audit: object[] = [];
  const accepted = mockInteraction({ buttonId, blocked: true });
  await handleInteraction(accepted.interaction, store, guildId, record => audit.push(record));
  assert.equal(JSON.parse(accepted.output.at(-1) ?? '{}').content, `You accepted **Stardew Valley**.\n${dmError}`);
  assert.ok(!accepted.output.join().includes(key));
  assert.ok(accepted.dms.join().includes(key));
  assert.deepEqual(accepted.channelPosts, [{
    route: `/channels/${channelId}/messages`,
    body: {
      content: '🎉 <@player> claimed **Stardew Valley**!', allowed_mentions: { parse: [] },
      flags: MessageFlags.SuppressEmbeds, nonce: 'claim-1', enforce_nonce: true,
    },
  }]);

  const duplicate = mockInteraction({ buttonId });
  await handleInteraction(duplicate.interaction, store, guildId);
  assert.deepEqual(duplicate.channelPosts, []);
  assert.deepEqual(duplicate.dms, []);

  const cooldown = mockInteraction();
  await handleInteraction(cooldown.interaction, store, guildId);
  assert.equal(cooldown.output.length, 1);
  const cooldownMessage = JSON.parse(cooldown.output[0]);
  assert.equal(cooldownMessage.flags, MessageFlags.Ephemeral);
  assert.match(cooldownMessage.content, /^You’ve already claimed a game\. Your next roll is available <t:\d+:R>\.$/);

  const failedRetry = mockInteraction({ commandName: 'mains-role', subcommand: 'retry-dm', blocked: true, roles: [] });
  await handleInteraction(failedRetry.interaction, store, guildId);
  assert.equal(JSON.parse(failedRetry.output.at(-1) ?? '{}').content, dmError);

  const retry = mockInteraction({ commandName: 'mains-role', subcommand: 'retry-dm', roles: [] });
  await handleInteraction(retry.interaction, store, guildId, record => audit.push(record));
  assert.deepEqual(retry.dms, accepted.dms);
  assert.equal(JSON.parse(retry.dms[0]).content, [
    'Your Steam key for **Stardew Valley**:',
    `\`${key}\``,
    '',
    'You can redeem your Steam code at this link below:',
    '<https://store.steampowered.com/account/registerkey>',
    '',
    'Feel free to trade this key with others on Discord. DM me if you have any issues.',
    '',
    'Hope you enjoy! - Johnnyhoboy',
  ].join('\n'));
  assert.match(retry.output.join(), /sent your Steam key by DM/);
  assert.ok(!retry.output.join().includes(key));
  assert.deepEqual(retry.channelPosts, []);
  const auditContext = { event: 'giveaway-audit', userId: 'player', interactionId: 'test-interaction', channelId, offerId: 1, game: 'Stardew Valley' };
  assert.deepEqual(audit, [
    { ...auditContext, action: 'accept', outcome: 'accepted', delivery: 'pending', announced: true },
    { ...auditContext, action: '/mains-role retry-dm', outcome: 'sent' },
  ]);
});

test('an empty inventory replies privately and leaves the weekly roll available after a restock', async t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.updateSettings(guildId, { roleId });

  const empty = mockInteraction();
  const audit: string[] = [];
  const recordOutcome = ({ outcome }: { outcome: string }) => audit.push(outcome);
  await handleInteraction(empty.interaction, store, guildId, recordOutcome);
  assert.deepEqual(empty.output.map(value => JSON.parse(value)), [{
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
    content: 'There are no games available right now. Your roll is still available. Try again when more keys are added.',
  }]);
  assert.deepEqual(empty.dms, []);
  assert.deepEqual(empty.channelPosts, []);

  store.importInventory(guildId, [{ title: 'Stardew Valley', titleKey: 'stardew valley', key, steamAppId: 413150 }]);
  const restocked = mockInteraction();
  await handleInteraction(restocked.interaction, store, guildId, recordOutcome);
  assert.match(JSON.parse(restocked.output.at(-1) ?? '{}').content, /You have rolled:.*\n.*Stardew Valley/);
  assert.equal(store.counts(guildId).reserved, 1);
  assert.deepEqual(audit, ['empty', 'offer']);
});

test('reroll replaces the old offer with the animation before revealing the new title', async t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.updateSettings(guildId, { roleId });
  store.importInventory(guildId, [{ title: 'Stardew Valley', titleKey: 'stardew valley', key, steamAppId: 413150 }]);
  const first = store.roll(guildId, 'player');
  assert.equal(first.kind, 'offer');
  store.importInventory(guildId, [{ title: 'Palworld', titleKey: 'palworld', key: 'DUMMY-CCCCC-DDDDD', steamAppId: 1623730 }]);

  const reroll = mockInteraction({ buttonId: `giveaway:reroll:${first.offer.id}:0` });
  const audit: object[] = [];
  const reveal = handleInteraction(reroll.interaction, store, guildId, record => audit.push(record));
  assert.deepEqual(reroll.output.map(value => JSON.parse(value)), [{ content: 'Generating.', components: [] }]);
  await reveal;
  assert.deepEqual(reroll.output.slice(1, -1).map(value => JSON.parse(value).content), ['Generating..', 'Generating...']);
  assert.match(reroll.output.at(-1) ?? '', /__\*\*Palworld\*\*__/);
  assert.deepEqual(reroll.channelPosts, []);
  assert.deepEqual(audit, [{
    event: 'giveaway-audit', action: 'reroll', userId: 'player', interactionId: 'test-interaction', channelId,
    outcome: 'offer', offerId: first.offer.id, game: 'Palworld',
  }]);
});

test('Cancel replaces the private offer with a confirmation and releases the key', async t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.updateSettings(guildId, { roleId, cooldownHours: 24, rerollLimit: 2 });
  store.importInventory(guildId, [{ title: 'Stardew Valley', titleKey: 'stardew valley', key, steamAppId: 413150 }]);
  const rolledAt = Date.now() - 60_000;
  const roll = store.roll(guildId, 'player', rolledAt);
  assert.equal(roll.kind, 'offer');
  store.importInventory(guildId, [{ title: 'Palworld', titleKey: 'palworld', key: 'DUMMY-CCCCC-DDDDD', steamAppId: 1623730 }]);
  assert.equal(store.act(guildId, 'player', roll.offer.id, 0, 'reroll', rolledAt).kind, 'offer');

  const cancelled = mockInteraction({ buttonId: `giveaway:cancel:${roll.offer.id}:1` });
  const audit: string[] = [];
  await handleInteraction(cancelled.interaction, store, guildId, ({ action, outcome }) => audit.push(`${action}/${outcome}`));
  assert.deepEqual(cancelled.updates, [{
    content: [
      'Offer canceled. **Palworld** was not claimed.',
      'Rerolls remaining on this roll: **1**.',
      `Your next fresh roll is available <t:${Math.ceil((rolledAt + 24 * HOUR) / 1000)}:R>.`,
    ].join('\n'),
    components: [],
    allowedMentions: { parse: [] },
  }]);
  assert.deepEqual(cancelled.deletedReplies, []);
  assert.deepEqual(cancelled.dms, []);
  assert.deepEqual(cancelled.channelPosts, []);
  assert.deepEqual({ ...store.counts(guildId) }, { available: 2, reserved: 0, claimed: 0, pending: 0 });
  assert.deepEqual(audit, ['cancel/cancelled']);
});

test('a failed channel post leaves the Steam key DM and private confirmation intact', async t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  t.mock.method(console, 'error', () => {});
  store.updateSettings(guildId, { roleId });
  store.importInventory(guildId, [{ title: 'Stardew Valley', titleKey: 'stardew valley', key, steamAppId: 413150 }]);
  const roll = store.roll(guildId, 'player');
  assert.equal(roll.kind, 'offer');

  const accepted = mockInteraction({ buttonId: `giveaway:accept:${roll.offer.id}:0`, channelBlocked: true });
  await handleInteraction(accepted.interaction, store, guildId);
  assert.ok(accepted.dms.join().includes(key));
  assert.match(accepted.output.join(), /sent your Steam key by DM/);
  assert.match(accepted.output.join(), /post the announcement in this channel/);
  assert.ok(!accepted.output.join().includes(key));
});

test('an administrator can set the five-minute offer timer for future rolls', async t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.importInventory(guildId, [
    { title: 'Stardew Valley', titleKey: 'stardew valley', key },
    { title: 'Palworld', titleKey: 'palworld', key: 'DUMMY-CCCCC-DDDDD' },
  ]);
  const now = Date.now();
  const first = store.roll(guildId, 'first-member', now);
  assert.equal(first.kind, 'offer');
  assert.equal(first.offer.expiresAt - now, 5 * 60_000);

  const admin = mockInteraction({ commandName: 'gift-bot-admin', subcommand: 'configure', admin: true, offerMinutes: 10 });
  await handleInteraction(admin.interaction, store, guildId);
  assert.match(admin.output.join(), /Offer duration: \*\*10 minutes\*\*/);
  const active = store.roll(guildId, 'first-member', now);
  assert.equal(active.kind, 'existing');
  assert.equal(active.offer.expiresAt, first.offer.expiresAt);
  const next = store.roll(guildId, 'second-member', now);
  assert.equal(next.kind, 'offer');
  assert.equal(next.offer.expiresAt - now, 10 * 60_000);
});

test('only an administrator can privately reset a member’s cooldown and spent rerolls', async t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.importInventory(guildId, [
    { title: 'Stardew Valley', titleKey: 'stardew valley', key },
    { title: 'Palworld', titleKey: 'palworld', key: 'DUMMY-CCCCC-DDDDD' },
  ]);
  const original = store.roll(guildId, 'player');
  assert.equal(original.kind, 'offer');
  const rerolled = store.act(guildId, 'player', original.offer.id, 0, 'reroll');
  assert.equal(rerolled.kind, 'offer');
  assert.equal(rerolled.offer.rerollsUsed, 1);

  const reset = { commandName: 'gift-bot-admin', subcommand: 'reset', targetUser: 'player' };
  const nonAdmin = mockInteraction(reset);
  await handleInteraction(nonAdmin.interaction, store, guildId);
  assert.match(nonAdmin.output.join(), /Administrator permission/);
  assert.deepEqual(store.roll(guildId, 'player'), { kind: 'existing', offer: rerolled.offer });

  const admin = mockInteraction({ ...reset, admin: true });
  await handleInteraction(admin.interaction, store, guildId);
  const confirmation = JSON.parse(admin.output[0]);
  assert.equal(confirmation.flags, MessageFlags.Ephemeral);
  assert.match(confirmation.content, /Reset the roll cooldown and rerolls for <@player>/);
  assert.equal(store.act(guildId, 'player', original.offer.id, 1, 'accept').kind, 'stale');
  const fresh = store.roll(guildId, 'player');
  assert.equal(fresh.kind, 'offer');
  assert.equal(fresh.offer.rerollsUsed, 0);
  assert.equal(fresh.offer.rerollLimit, 1);
});

test('restore-key suggests claims and requires an administrator and unused confirmation', async t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  store.importInventory(guildId, [{ title: 'Stardew Valley', titleKey: 'stardew valley', key }]);
  const roll = store.roll(guildId, 'player');
  assert.equal(roll.kind, 'offer');
  assert.equal(store.act(guildId, 'player', roll.offer.id, 0, 'accept').kind, 'accepted');
  const args = { commandName: 'gift-bot-admin', subcommand: 'restore-key', targetUser: 'player', selectedClaim: String(roll.offer.id) };

  const deniedList = mockInteraction({ ...args, search: 'stardew' });
  await handleInteraction(deniedList.interaction, store, guildId);
  assert.deepEqual(JSON.parse(deniedList.output[0]), []);
  const allowedList = mockInteraction({ ...args, search: 'STARDEW', admin: true });
  await handleInteraction(allowedList.interaction, store, guildId);
  assert.deepEqual(JSON.parse(allowedList.output[0]), [{ name: `Stardew Valley (claim #${roll.offer.id})`, value: String(roll.offer.id) }]);

  const denied = mockInteraction({ ...args, unused: true });
  await handleInteraction(denied.interaction, store, guildId);
  assert.match(denied.output.join(), /Administrator permission/);
  const unconfirmed = mockInteraction({ ...args, admin: true, unused: false });
  await handleInteraction(unconfirmed.interaction, store, guildId);
  assert.match(unconfirmed.output.join(), /never redeemed/);
  assert.equal(store.counts(guildId).claimed, 1);

  const restored = mockInteraction({ ...args, admin: true, unused: true });
  await handleInteraction(restored.interaction, store, guildId);
  assert.equal(JSON.parse(restored.output[0]).flags, MessageFlags.Ephemeral);
  assert.match(restored.output[1], /Returned .*Stardew Valley/);
  assert.equal(restored.output.join().includes(key), false);
  assert.deepEqual(restored.channelPosts, []);
  assert.deepEqual(restored.dms, []);
  assert.equal(store.counts(guildId).available, 1);
  assert.equal(store.roll(guildId, 'player').kind, 'cooldown');
});

test('restore-key unstrikes only the matching Doc rows and releases the key after a successful write', async t => {
  const store = new GiveawayStore(':memory:');
  t.after(() => store.close());
  const documentId = 'working-copy';
  const title = 'Stardew Valley';
  store.importInventory(guildId, [{ title, titleKey: 'stardew valley', key }], false, documentId);
  const roll = store.roll(guildId, 'player');
  assert.equal(roll.kind, 'offer');
  assert.equal(store.act(guildId, 'player', roll.offer.id, 0, 'accept').kind, 'accepted');

  const line = `${title} : ${key}`;
  const crossedOut = { strikethrough: true, bold: true };
  const document = {
    revisionId: 'test-revision',
    tabs: ['first', 'second'].map(tabId => ({
      tabProperties: { tabId },
      documentTab: { body: { content: [{ paragraph: { elements: [
        { startIndex: 1, textRun: { content: `${line}\n`, textStyle: crossedOut } },
        { startIndex: line.length + 2, textRun: { content: `${title} : DUMMY-CCCCC-DDDDD\n`, textStyle: crossedOut } },
      ] } }] } },
    })),
  };
  const writes: unknown[] = [];
  const client = {
    async request({ method, data }: { method?: string; data?: unknown }) {
      if (method !== 'POST') return { data: document };
      writes.push(data);
      if (writes.length === 1) throw new Error('Could not edit the Doc');
      return { data: {} };
    },
  };
  t.mock.method(GoogleAuth.prototype, 'getClient', async () => client);

  const args = { commandName: 'gift-bot-admin', subcommand: 'restore-key', targetUser: 'player', selectedClaim: String(roll.offer.id), admin: true, unused: true };
  const failed = mockInteraction(args);
  await handleInteraction(failed.interaction, store, guildId);
  assert.match(failed.output[1], /Editor access/);
  assert.equal(store.counts(guildId).claimed, 1);

  const restored = mockInteraction(args);
  const concurrent = mockInteraction(args);
  await Promise.all([restored, concurrent].map(({ interaction }) => handleInteraction(interaction, store, guildId)));
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], {
    writeControl: { requiredRevisionId: 'test-revision' },
    requests: ['first', 'second'].map(tabId => ({
      updateTextStyle: {
        range: { startIndex: 1, endIndex: line.length + 1, tabId },
        textStyle: { strikethrough: false }, fields: 'strikethrough',
      },
    })),
  });
  assert.match(restored.output[1], /Returned .*Stardew Valley/);
  assert.match(concurrent.output[1], /Select a claim from the list/);
  assert.equal(restored.output.join().includes(key), false);
  assert.equal(store.counts(guildId).available, 1);
});

function useGoogleDoc(t: TestContext, docId?: string) {
  const original = process.env.GOOGLE_DOC_ID;
  if (docId === undefined) delete process.env.GOOGLE_DOC_ID;
  else process.env.GOOGLE_DOC_ID = docId;
  t.after(() => {
    if (original === undefined) delete process.env.GOOGLE_DOC_ID;
    else process.env.GOOGLE_DOC_ID = original;
  });
}

function mockInteraction(options: {
  commandName?: string;
  subcommand?: string;
  buttonId?: string;
  modalId?: string;
  input?: string;
  admin?: boolean;
  blocked?: boolean;
  channelBlocked?: boolean;
  offerMinutes?: number;
  targetUser?: string;
  selectedClaim?: string;
  unused?: boolean;
  search?: string;
  roles?: string[];
} = {}) {
  const output: string[] = [];
  const dms: string[] = [];
  const updates: unknown[] = [];
  const deletedReplies: string[] = [];
  const channelPosts: { route: string; body: unknown }[] = [];
  const record = (value: unknown) => { output.push(JSON.stringify(value)); };
  const interaction = {
    id: 'test-interaction',
    guildId,
    channelId,
    client: { rest: { post: async (route: string, { body }: { body: unknown }) => {
      if (options.channelBlocked) throw new Error('Cannot send to channel');
      channelPosts.push({ route, body });
    } } },
    member: { roles: options.roles ?? [roleId] },
    memberPermissions: { has: (permission: bigint) => !!options.admin && permission === PermissionFlagsBits.Administrator },
    user: {
      id: 'player',
      send: (value: unknown) => {
        dms.push(JSON.stringify(value));
        if (options.blocked) throw new Error('DM blocked');
      },
    },
    isChatInputCommand: () => !options.buttonId && !options.modalId,
    isAutocomplete: () => options.search !== undefined,
    isButton: () => !!options.buttonId,
    isModalSubmit: () => !!options.modalId,
    commandName: options.commandName ?? 'mains-roll',
    options: {
      getSubcommand: () => options.subcommand ?? 'roll',
      getRole: () => null,
      get: () => options.targetUser ? { value: options.targetUser } : null,
      getFocused: () => options.search,
      getUser: () => options.targetUser ? { id: options.targetUser } : null,
      getInteger: (name: string) => name === 'offer-minutes' ? options.offerMinutes ?? null : null,
      getString: () => options.selectedClaim ?? null,
      getBoolean: (name: string) => name === 'unused' ? options.unused ?? null : null,
    },
    fields: { getTextInputValue: () => options.input },
    customId: options.buttonId ?? options.modalId,
    showModal: record,
    deferReply: record,
    deferUpdate: () => undefined,
    deleteReply: (message = '@original') => { deletedReplies.push(message); },
    reply: record,
    update: (value: unknown) => { updates.push(value); record(value); },
    editReply: record,
    respond: record,
  } as unknown as Interaction;
  return { interaction, output, dms, channelPosts, deletedReplies, updates };
}
