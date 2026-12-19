import { setTimeout as delay } from 'node:timers/promises';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, LabelBuilder, MessageFlags, ModalBuilder,
  PermissionFlagsBits, Routes, TextInputBuilder, TextInputStyle, escapeMarkdown,
} from 'discord.js';
import type { AutocompleteInteraction, ButtonInteraction, ChatInputCommandInteraction, Interaction, ModalSubmitInteraction, User } from 'discord.js';
import { appendGoogleInventory, clearGoogleDocClaim, configuredGoogleDocId, readGoogleInventory, withGoogleInventory } from './google-doc.ts';
import { importSummary, normalizeTitle, parseInventory } from './inventory.ts';
import { steamStoreLink } from './steam.ts';
import type { GiveawayStore, OfferAction } from './store.ts';

const addKeysModal = 'giveaway-admin:add-keys';
const keyInput = 'keys';
const privateMessage = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } };
const buttonPattern = /^giveaway:(accept|reroll|cancel):(\d+):(\d+)$/;

type Settings = ReturnType<GiveawayStore['settings']>;
type Offer = Extract<ReturnType<GiveawayStore['roll']>, { kind: 'offer' }>['offer'];
type DeliveryStatus = 'sent' | 'pending' | 'unavailable';
type AuditOutcome = {
  outcome: string;
  offerId?: number;
  game?: string;
  memberId?: string;
  delivery?: DeliveryStatus;
  announced?: boolean;
  added?: number;
  duplicates?: number;
};
type RecordOutcome = (outcome: AuditOutcome) => void;
type AuditRecord = AuditOutcome & {
  event: 'giveaway-audit';
  action: string;
  userId: string;
  interactionId: string;
  channelId: string | null;
  handlerFailed?: true;
};

export async function handleInteraction(
  interaction: Interaction, store: GiveawayStore, guildId: string, writeAudit?: (record: AuditRecord) => void,
) {
  if (interaction.guildId !== guildId) return;

  async function audit(action: string, run: (record: RecordOutcome) => Promise<void>) {
    let result: AuditOutcome | undefined;
    let failed = false;
    try {
      await run(outcome => { result = outcome; });
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      writeAudit?.({
        event: 'giveaway-audit', action, userId: interaction.user.id,
        interactionId: interaction.id, channelId: interaction.channelId,
        ...(result ?? { outcome: failed ? 'error' : 'completed' }),
        ...(failed ? { handlerFailed: true } : {}),
      });
    }
  }

  if (interaction.isAutocomplete()) {
    if (interaction.commandName === 'gift-bot-admin' && interaction.options.getSubcommand() === 'restore-key') {
      await suggestClaims(interaction, store, guildId);
    }
    return;
  }

  if (interaction.isChatInputCommand()) {
    if (interaction.commandName === 'mains-roll') return audit('/mains-roll', record => rollCommand(interaction, store, guildId, record));
    if (interaction.commandName === 'mains-role' && interaction.options.getSubcommand() === 'retry-dm') {
      return audit('/mains-role retry-dm', async record => {
        await interaction.deferReply(privateMessage);
        const { content, status, offerId, game } = await sendKey(store, guildId, interaction.user, null);
        record({ outcome: status, offerId, game });
        await interaction.editReply({ content, allowedMentions: { parse: [] } });
      });
    }
    if (interaction.commandName === 'gift-bot-admin') {
      const subcommand = interaction.options.getSubcommand();
      return audit(`/gift-bot-admin ${subcommand}`, record => adminCommand(interaction, store, guildId, subcommand, record));
    }
    return;
  }

  if (interaction.isButton()) {
    const match = buttonPattern.exec(interaction.customId);
    if (match) {
      const [, action, id, version] = match;
      return audit(action, record => offerButton(interaction, store, guildId, action as OfferAction, Number(id), Number(version), record));
    }
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId === addKeysModal) {
    return audit('/gift-bot-admin add-keys submit', record => addKeys(interaction, store, guildId, record));
  }
}

async function rollCommand(interaction: ChatInputCommandInteraction, store: GiveawayStore, guildId: string, record: RecordOutcome) {
  const ineligible = roleMessage(interaction, store.settings(guildId));
  if (ineligible) {
    record({ outcome: 'denied' });
    await interaction.reply({ ...privateMessage, content: ineligible });
    return;
  }

  const result = store.roll(guildId, interaction.user.id);
  const offer = 'offer' in result ? result.offer : undefined;
  record({ outcome: result.kind, offerId: offer?.id, game: offer?.title });
  switch (result.kind) {
    case 'offer':
      await revealOffer(interaction, result.offer);
      break;
    case 'existing':
      await interaction.deferReply(privateMessage);
      await interaction.editReply(await offerMessage(result.offer));
      break;
    case 'cooldown': {
      const claim = result.claimed ? 'You’ve already claimed a game. ' : '';
      await interaction.reply({ ...privateMessage, content: `${claim}Your next roll is available ${relativeTime(result.nextRollAt)}.` });
      break;
    }
    case 'paused':
      await interaction.reply({ ...privateMessage, content: 'The giveaway is paused.' });
      break;
    case 'empty':
      await interaction.reply({ ...privateMessage, content: 'There are no games available right now. Your roll is still available. Try again when more keys are added.' });
  }
}

async function offerButton(
  interaction: ButtonInteraction, store: GiveawayStore, guildId: string, action: OfferAction, id: number, version: number,
  record: RecordOutcome,
) {
  const ineligible = action === 'cancel' ? undefined : roleMessage(interaction, store.settings(guildId));
  if (ineligible) {
    record({ outcome: 'denied', offerId: id });
    await interaction.reply({ ...privateMessage, content: ineligible });
    return;
  }

  const result = store.act(guildId, interaction.user.id, id, version, action);
  const game = result.kind === 'offer' ? result.offer.title : 'title' in result ? result.title : undefined;
  const outcome = { outcome: result.kind, offerId: id, game };
  record(outcome);
  switch (result.kind) {
    case 'offer':
      await revealOffer(interaction, result.offer);
      break;
    case 'cancelled': {
      const rollTiming = result.nextRollAt > Date.now()
        ? `Your next fresh roll is available ${relativeTime(result.nextRollAt)}.`
        : 'Your next fresh roll is available now. Use `/mains-roll` to start.';
      await interaction.update({
        content: [
          `Offer canceled. **${escapeMarkdown(result.title)}** was not claimed.`,
          `Rerolls remaining on this roll: **${result.rerollsRemaining}**.`,
          rollTiming,
        ].join('\n'),
        components: [],
        allowedMentions: { parse: [] },
      });
      break;
    }
    case 'accepted': {
      await interaction.deferUpdate();
      const [delivery, announced] = await Promise.all([
        sendKey(store, guildId, interaction.user, result.id),
        announceClaim(interaction, result.id, result.title),
      ]);
      record({ ...outcome, delivery: delivery.status, announced });
      await interaction.editReply({
        content: `You accepted **${escapeMarkdown(result.title)}**.\n${delivery.content}${announced ? '' : '\nI couldn’t post the announcement in this channel.'}`,
        components: [],
        allowedMentions: { parse: [] },
      });
      break;
    }
    case 'stale':
      await interaction.reply({ ...privateMessage, content: 'This offer is no longer current. Use `/mains-roll` to see your current offer or cooldown.' });
      break;
    case 'limit':
      await interaction.reply({ ...privateMessage, content: 'You’ve used all rerolls for this offer. You can still accept the current game.' });
      break;
    case 'paused':
      await interaction.reply({ ...privateMessage, content: 'The giveaway is paused. You can still accept the current game.' });
      break;
    case 'no-alternative':
      await interaction.reply({ ...privateMessage, content: 'There’s no other title available for this roll. Your current offer and remaining rerolls are still available.' });
  }
}

async function announceClaim(interaction: ButtonInteraction, id: number, title: string) {
  try {
    await interaction.client.rest.post(Routes.channelMessages(interaction.channelId), {
      body: {
        content: `🎉 <@${interaction.user.id}> claimed **${escapeMarkdown(title)}**!`,
        allowed_mentions: { parse: [] },
        flags: MessageFlags.SuppressEmbeds,
        nonce: `claim-${id}`,
        enforce_nonce: true,
      },
    });
    return true;
  } catch {
    console.error(`Could not post the giveaway announcement for interaction ${interaction.id}.`);
    return false;
  }
}

async function revealOffer(interaction: ChatInputCommandInteraction | ButtonInteraction, offer: Offer) {
  const loading = { content: 'Generating.', components: [] };
  if (interaction.isButton()) {
    await interaction.update(loading);
  } else {
    await interaction.reply({ ...privateMessage, ...loading });
  }

  const [message] = await Promise.all([offerMessage(offer), animateGenerating(interaction)]);
  await interaction.editReply(message);
}

async function animateGenerating(interaction: ChatInputCommandInteraction | ButtonInteraction) {
  const started = performance.now();
  for (const [index, content] of ['Generating..', 'Generating...'].entries()) {
    const wait = (index + 1) * 650 - (performance.now() - started);
    if (wait <= 0) continue;
    await delay(wait);
    try {
      await interaction.editReply({ content });
    } catch {
      break;
    }
  }
  await delay(Math.max(0, 2_000 - (performance.now() - started)));
}

async function offerMessage(offer: Offer) {
  const remaining = offer.rerollLimit - offer.rerollsUsed;
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`giveaway:accept:${offer.id}:${offer.rerollsUsed}`).setLabel('Accept').setStyle(ButtonStyle.Success),
  );
  if (remaining > 0) {
    buttons.addComponents(new ButtonBuilder().setCustomId(`giveaway:reroll:${offer.id}:${offer.rerollsUsed}`)
      .setLabel('Reroll').setStyle(ButtonStyle.Secondary));
  }
  buttons.addComponents(new ButtonBuilder().setCustomId(`giveaway:cancel:${offer.id}:${offer.rerollsUsed}`)
    .setLabel('Cancel').setStyle(ButtonStyle.Secondary));
  const steam = await steamStoreLink(offer.title, offer.steamAppId);
  buttons.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(steam.label).setURL(steam.url));
  return {
    content: [
      'You have rolled:',
      `__**${escapeMarkdown(offer.title)}**__ 🎉`,
      `This offer expires ${relativeTime(offer.expiresAt)}.`,
      'Once you hit accept, this Steam key is removed, so please use it wisely.',
      `Rerolls remaining: **${remaining}**.`,
    ].join('\n'),
    components: [buttons],
    allowedMentions: { parse: [] },
  };
}

async function sendKey(
  store: GiveawayStore, guildId: string, user: User, id: number | null,
): Promise<{ content: string; status: DeliveryStatus; offerId?: number; game?: string }> {
  const delivery = store.claimDelivery(guildId, user.id, id);
  if (!delivery) {
    return {
      status: 'unavailable',
      content: id === null ? 'You have no Steam key ready to retry. If delivery is in progress, try again in a moment.' :
        'Check your DMs. If the key doesn’t arrive, use `/mains-role retry-dm`.',
    };
  }

  const offer = { offerId: delivery.id, game: delivery.title };
  try {
    await user.send({
      content: [
        `Your Steam key for **${escapeMarkdown(delivery.title)}**:`,
        `\`${delivery.key}\``,
        '',
        'You can redeem your Steam code at this link below:',
        '<https://store.steampowered.com/account/registerkey>',
        '',
        'Feel free to trade this key with others on Discord. DM me if you have any issues.',
        '',
        'Hope you enjoy! - Johnnyhoboy',
      ].join('\n'),
      allowedMentions: { parse: [] },
      nonce: `giveaway-${delivery.id}`,
      enforceNonce: true,
    });
  } catch {
    store.finishDelivery(delivery, false);
    return {
      ...offer, status: 'pending',
      content: 'I couldn’t send your DM. Check your Discord DM settings, then use `/mains-role retry-dm` to try again.',
    };
  }
  store.finishDelivery(delivery, true);
  return { ...offer, status: 'sent', content: 'I sent your Steam key by DM.' };
}

async function adminCommand(
  interaction: ChatInputCommandInteraction, store: GiveawayStore, guildId: string, subcommand: string, record: RecordOutcome,
) {
  if (!isAdmin(interaction)) {
    record({ outcome: 'denied' });
    await interaction.reply({ ...privateMessage, content: 'You need the Administrator permission to manage the giveaway.' });
    return;
  }

  switch (subcommand) {
    case 'configure':
      await configure(interaction, store, guildId, record);
      break;
    case 'add-keys':
      await interaction.showModal(new ModalBuilder().setCustomId(addKeysModal).setTitle('Add Steam keys')
        .addLabelComponents(new LabelBuilder().setLabel('One game and key per line')
          .setTextInputComponent(new TextInputBuilder().setCustomId(keyInput).setStyle(TextInputStyle.Paragraph)
            .setPlaceholder('Game name : XXXXX-XXXXX-XXXXX').setMaxLength(4000).setRequired(true))));
      record({ outcome: 'form-opened' });
      break;
    case 'inventory': {
      const counts = store.counts(guildId);
      record({ outcome: 'viewed' });
      await interaction.reply({ ...privateMessage, content: `Available: **${counts.available}**\nReserved: **${counts.reserved}**\nClaimed: **${counts.claimed}**\nPending DMs: **${counts.pending}**` });
      break;
    }
    case 'reset': {
      const member = interaction.options.getUser('member', true);
      store.resetMemberRoll(guildId, member.id);
      record({ outcome: 'reset', memberId: member.id });
      await interaction.reply({
        ...privateMessage,
        content: `Reset the roll cooldown and rerolls for <@${member.id}>. Their next \`/mains-roll\` starts a fresh offer.`,
      });
      break;
    }
    case 'restore-key':
      await restoreKey(interaction, store, guildId, record);
      break;
    case 'sync-doc':
      await syncDoc(interaction, store, guildId, record);
  }
}

async function addKeys(interaction: ModalSubmitInteraction, store: GiveawayStore, guildId: string, record: RecordOutcome) {
  if (!isAdmin(interaction)) {
    record({ outcome: 'denied' });
    await interaction.reply({ ...privateMessage, content: 'You need the Administrator permission to add keys.' });
    return;
  }

  const { entries, invalidLines, otherPlatformLines } = parseInventory(interaction.fields.getTextInputValue(keyInput));
  const documentId = configuredGoogleDocId();
  if (!documentId || !entries.length) {
    const counts = store.importInventory(guildId, entries);
    record({ outcome: 'imported', ...counts });
    await interaction.reply({ ...privateMessage, content: importSummary(counts, invalidLines, false, otherPlatformLines) });
    return;
  }

  await interaction.deferReply(privateMessage);
  const message = await withGoogleInventory(async () => {
    const newEntries = store.unregisteredEntries(entries);
    let saved: Awaited<ReturnType<typeof appendGoogleInventory>>;
    try {
      saved = await appendGoogleInventory(documentId, newEntries);
    } catch {
      record({ outcome: 'doc-write-failed' });
      return 'I couldn’t confirm the Google Doc update. Check that the bot has Editor access, then submit the same keys again to retry.';
    }

    let added: number;
    try {
      ({ added } = store.importInventory(guildId, saved.entries, false, documentId));
    } catch {
      record({ outcome: 'inventory-import-failed' });
      return 'The keys are in the Google Doc. Run `/gift-bot-admin sync-doc` to finish adding them to the giveaway.';
    }
    const counts = { added, duplicates: entries.length - added - saved.skippedUsed };
    record({ outcome: 'imported', ...counts });
    const used = saved.skippedUsed ? ` ${saved.skippedUsed} key(s) marked used in the Doc skipped.` : '';
    return `${importSummary(counts, invalidLines, false, otherPlatformLines)} ${saved.appended} new row(s) saved to the Google Doc.${used}`;
  });
  await interaction.editReply(message);
}

async function suggestClaims(interaction: AutocompleteInteraction, store: GiveawayStore, guildId: string) {
  const memberId = interaction.options.get('member')?.value;
  const claims = isAdmin(interaction) && typeof memberId === 'string'
    ? store.acceptedClaims(guildId, memberId, normalizeTitle(interaction.options.getFocused())) : [];
  await interaction.respond(claims.map(({ id, title }) => ({
    name: `${title.slice(0, 75).toWellFormed()} (claim #${id})`, value: String(id),
  })));
}

async function restoreKey(interaction: ChatInputCommandInteraction, store: GiveawayStore, guildId: string, record: RecordOutcome) {
  if (!interaction.options.getBoolean('unused', true)) {
    record({ outcome: 'unused-unconfirmed' });
    await interaction.reply({ ...privateMessage, content: 'Choose `unused:True` only after confirming the key was never redeemed.' });
    return;
  }

  const member = interaction.options.getUser('member', true);
  const selectedClaim = interaction.options.getString('claim', true);
  const claimId = Number(selectedClaim);
  if (!/^[1-9]\d*$/.test(selectedClaim) || !Number.isSafeInteger(claimId)) {
    record({ outcome: 'invalid-claim', memberId: member.id });
    await interaction.reply({ ...privateMessage, content: 'Select a game from the claim suggestions.' });
    return;
  }
  await interaction.deferReply(privateMessage);
  const result = await withGoogleInventory(async () => {
    const claim = store.restoreClaim(guildId, member.id, claimId);
    if (claim.kind !== 'needs-doc') return claim;
    const { documentId, key } = claim;
    try {
      if (!await clearGoogleDocClaim(documentId, key)) return { kind: 'doc-row-missing' } as const;
    } catch {
      return { kind: 'doc-update-failed' } as const;
    }
    return store.restoreClaim(guildId, member.id, claimId, { documentId, key });
  });
  record({ outcome: result.kind, offerId: claimId, memberId: member.id, game: result.kind === 'restored' ? result.title : undefined });

  switch (result.kind) {
    case 'restored':
      await interaction.editReply(`Returned **${escapeMarkdown(result.title)}** to the giveaway. The member’s roll cooldown and reroll limit are unchanged.`);
      break;
    case 'missing':
      await interaction.editReply('That claim is no longer active for this member. Select a claim from the list.');
      break;
    case 'delivering':
      await interaction.editReply('A DM delivery is in progress for that claim. Try again after it finishes.');
      break;
    case 'doc-row-missing':
      await interaction.editReply('I couldn’t locate the original key in its Google Doc. Check the row and try again.');
      break;
    case 'doc-update-failed':
      await interaction.editReply('I couldn’t update the Google Doc. Check that the bot has Editor access, then try again.');
      break;
    case 'needs-doc':
      await interaction.editReply('The claim’s Google Doc changed during verification. Review the entry and try again.');
  }
}

async function configure(interaction: ChatInputCommandInteraction, store: GiveawayStore, guildId: string, record: RecordOutcome) {
  const role = interaction.options.getRole('role');
  if (role?.id === guildId) {
    record({ outcome: 'invalid-role' });
    await interaction.reply({ ...privateMessage, content: 'Choose a dedicated giveaway role.' });
    return;
  }
  const cooldownHours = interaction.options.getInteger('cooldown-hours');
  const offerMinutes = interaction.options.getInteger('offer-minutes');
  const rerollLimit = interaction.options.getInteger('rerolls');
  const paused = interaction.options.getBoolean('paused');
  const changes: Partial<Settings> = {};
  if (role) changes.roleId = role.id;
  if (cooldownHours !== null) changes.cooldownHours = cooldownHours;
  if (offerMinutes !== null) changes.offerMinutes = offerMinutes;
  if (rerollLimit !== null) changes.rerollLimit = rerollLimit;
  if (paused !== null) changes.paused = Number(paused);
  const updating = Object.keys(changes).length > 0;
  const settings = updating ? store.updateSettings(guildId, changes) : store.settings(guildId);
  record({ outcome: updating ? 'updated' : 'viewed' });
  await interaction.reply({
    ...privateMessage,
    content: [
      `Eligible role: ${settings.roleId ? `<@&${settings.roleId}>` : 'Unset'}`,
      `Cooldown: **${settings.cooldownHours} hours**`,
      `Offer duration: **${settings.offerMinutes} minutes**`,
      `Rerolls per offer: **${settings.rerollLimit}**`,
      `Giveaway: **${settings.paused ? 'Paused' : 'Open'}**`,
    ].join('\n'),
  });
}

async function syncDoc(interaction: ChatInputCommandInteraction, store: GiveawayStore, guildId: string, record: RecordOutcome) {
  const documentId = configuredGoogleDocId();
  if (!documentId) {
    record({ outcome: 'doc-unconfigured' });
    await interaction.reply({ ...privateMessage, content: 'Set `GOOGLE_DOC_ID` to the ID of the private Google Doc on the bot host.' });
    return;
  }
  await interaction.deferReply(privateMessage);
  const preview = interaction.options.getBoolean('preview') ?? false;
  const message = await withGoogleInventory(async () => {
    let inventory: Awaited<ReturnType<typeof readGoogleInventory>>;
    try {
      inventory = await readGoogleInventory(documentId);
    } catch {
      record({ outcome: 'doc-read-failed' });
      return 'Couldn’t read the Google Doc. Check that the Docs API is enabled and the bot has access.';
    }
    const { entries, invalidLines, otherPlatformLines, crossedOut } = inventory;
    const counts = store.importInventory(guildId, entries, preview, documentId);
    record({ outcome: preview ? 'preview' : 'imported', ...counts });
    return `${preview ? 'Preview. ' : ''}${importSummary(counts, invalidLines, preview, otherPlatformLines)} ${crossedOut} entries marked used skipped.`;
  });
  await interaction.editReply(message);
}

function isAdmin(interaction: { memberPermissions: Interaction['memberPermissions'] }) {
  return interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
}

function roleMessage(interaction: ChatInputCommandInteraction | ButtonInteraction, settings: Settings) {
  if (!settings.roleId) return 'An administrator needs to configure the giveaway role first.';
  const roles = interaction.member?.roles;
  const eligible = Array.isArray(roles) ? roles.includes(settings.roleId) : roles?.cache.has(settings.roleId);
  return eligible ? undefined : `You need the <@&${settings.roleId}> role to use the giveaway.`;
}

function relativeTime(timestamp: number) {
  return `<t:${Math.ceil(timestamp / 1000)}:R>`;
}
