import { setTimeout as delay } from 'node:timers/promises';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, LabelBuilder, MessageFlags, ModalBuilder,
  PermissionFlagsBits, Routes, TextInputBuilder, TextInputStyle, escapeMarkdown,
} from 'discord.js';
import type { AutocompleteInteraction, ButtonInteraction, ChatInputCommandInteraction, Interaction, User } from 'discord.js';
import { configuredGoogleDocId, readGoogleInventory } from './google-doc.ts';
import { importSummary, normalizeTitle, parseInventory } from './inventory.ts';
import { steamStoreLink } from './steam.ts';
import type { GiveawayStore, OfferAction } from './store.ts';

const addKeysModal = 'giveaway-admin:add-keys';
const keyInput = 'keys';
const privateMessage = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } };
const buttonPattern = /^giveaway:(accept|reroll|cancel):(\d+):(\d+)$/;

type Settings = ReturnType<GiveawayStore['settings']>;
type Offer = Extract<ReturnType<GiveawayStore['roll']>, { kind: 'offer' }>['offer'];

export async function handleInteraction(interaction: Interaction, store: GiveawayStore, guildId: string) {
  if (interaction.guildId !== guildId) return;

  if (interaction.isAutocomplete()) {
    if (interaction.commandName === 'giveaway-admin' && interaction.options.getSubcommand() === 'restore-key') {
      await suggestClaims(interaction, store, guildId);
    }
    return;
  }

  if (interaction.isChatInputCommand()) {
    if (interaction.commandName === 'mains-roll') await rollCommand(interaction, store, guildId);
    if (interaction.commandName === 'giveaway' && interaction.options.getSubcommand() === 'retry-dm') {
      await interaction.deferReply(privateMessage);
      const delivery = await sendKey(store, guildId, interaction.user, null);
      await interaction.editReply({ content: delivery, allowedMentions: { parse: [] } });
    }
    if (interaction.commandName === 'giveaway-admin') await adminCommand(interaction, store, guildId);
    return;
  }

  if (interaction.isButton()) {
    const match = buttonPattern.exec(interaction.customId);
    if (match) await offerButton(interaction, store, guildId, match[1] as OfferAction, Number(match[2]), Number(match[3]));
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId === addKeysModal) {
    if (!isAdmin(interaction)) {
      await interaction.reply({ ...privateMessage, content: 'You need the Administrator permission to add keys.' });
      return;
    }
    const { entries, invalidLines, otherPlatformLines } = parseInventory(interaction.fields.getTextInputValue(keyInput));
    const counts = store.importInventory(guildId, entries);
    await interaction.reply({ ...privateMessage, content: importSummary(counts, invalidLines, false, otherPlatformLines) });
  }
}

async function rollCommand(interaction: ChatInputCommandInteraction, store: GiveawayStore, guildId: string) {
  const ineligible = roleMessage(interaction, store.settings(guildId));
  if (ineligible) {
    await interaction.reply({ ...privateMessage, content: ineligible });
    return;
  }

  const result = store.roll(guildId, interaction.user.id);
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
      await interaction.reply({ ...privateMessage, content: 'There are no games available right now. You can try again when more keys are available.' });
  }
}

async function offerButton(
  interaction: ButtonInteraction, store: GiveawayStore, guildId: string, action: OfferAction, id: number, version: number,
) {
  const ineligible = action === 'cancel' ? undefined : roleMessage(interaction, store.settings(guildId));
  if (ineligible) {
    await interaction.reply({ ...privateMessage, content: ineligible });
    return;
  }

  const result = store.act(guildId, interaction.user.id, id, version, action);
  switch (result.kind) {
    case 'offer':
      await revealOffer(interaction, result.offer);
      break;
    case 'cancelled':
      await interaction.deferUpdate();
      try {
        await interaction.deleteReply();
      } catch {
        await interaction.editReply({ content: 'Offer canceled. Use `/mains-roll` to try again.', components: [] });
      }
      break;
    case 'accepted': {
      await interaction.deferUpdate();
      const [delivery, announced] = await Promise.all([
        sendKey(store, guildId, interaction.user, result.id),
        announceClaim(interaction, result.id, result.title),
      ]);
      await interaction.editReply({
        content: `You accepted **${escapeMarkdown(result.title)}**.\n${delivery}${announced ? '' : '\nI couldn’t post the announcement in this channel.'}`,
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

async function sendKey(store: GiveawayStore, guildId: string, user: User, id: number | null) {
  const delivery = store.claimDelivery(guildId, user.id, id);
  if (!delivery) return id === null ? 'You have no Steam key ready to retry. If delivery is in progress, try again in a moment.' :
    'Check your DMs. If the key doesn’t arrive, use `/giveaway retry-dm`.';

  try {
    await user.send({
      content: `Your Steam key for **${escapeMarkdown(delivery.title)}**:\n\`${delivery.key}\`\n\nHope you enjoy! - John`,
      allowedMentions: { parse: [] },
      nonce: `giveaway-${delivery.id}`,
      enforceNonce: true,
    });
  } catch {
    store.finishDelivery(delivery, false);
    return 'I couldn’t send your DM. Check your Discord DM settings, then use `/giveaway retry-dm` to try again.';
  }
  store.finishDelivery(delivery, true);
  return 'I sent your Steam key by DM.';
}

async function adminCommand(interaction: ChatInputCommandInteraction, store: GiveawayStore, guildId: string) {
  if (!isAdmin(interaction)) {
    await interaction.reply({ ...privateMessage, content: 'You need the Administrator permission to manage the giveaway.' });
    return;
  }

  switch (interaction.options.getSubcommand()) {
    case 'configure':
      await configure(interaction, store, guildId);
      break;
    case 'add-keys':
      await interaction.showModal(new ModalBuilder().setCustomId(addKeysModal).setTitle('Add Steam keys')
        .addLabelComponents(new LabelBuilder().setLabel('One game and key per line')
          .setTextInputComponent(new TextInputBuilder().setCustomId(keyInput).setStyle(TextInputStyle.Paragraph)
            .setPlaceholder('Game name : XXXXX-XXXXX-XXXXX').setMaxLength(4000).setRequired(true))));
      break;
    case 'inventory': {
      const counts = store.counts(guildId);
      await interaction.reply({ ...privateMessage, content: `Available: **${counts.available}**\nReserved: **${counts.reserved}**\nClaimed: **${counts.claimed}**\nPending DMs: **${counts.pending}**` });
      break;
    }
    case 'reset': {
      const member = interaction.options.getUser('member', true);
      store.resetMemberRoll(guildId, member.id);
      await interaction.reply({
        ...privateMessage,
        content: `Reset the roll cooldown and rerolls for <@${member.id}>. Their next \`/mains-roll\` starts a fresh offer.`,
      });
      break;
    }
    case 'restore-key':
      await restoreKey(interaction, store, guildId);
      break;
    case 'sync-doc':
      await syncDoc(interaction, store, guildId);
  }
}

async function suggestClaims(interaction: AutocompleteInteraction, store: GiveawayStore, guildId: string) {
  const memberId = interaction.options.get('member')?.value;
  const claims = isAdmin(interaction) && typeof memberId === 'string'
    ? store.acceptedClaims(guildId, memberId, normalizeTitle(interaction.options.getFocused())) : [];
  await interaction.respond(claims.map(({ id, title }) => ({
    name: `${title.slice(0, 75).toWellFormed()} (claim #${id})`, value: String(id),
  })));
}

async function restoreKey(interaction: ChatInputCommandInteraction, store: GiveawayStore, guildId: string) {
  if (!interaction.options.getBoolean('unused', true)) {
    await interaction.reply({ ...privateMessage, content: 'Choose `unused:True` only after confirming the key was never redeemed.' });
    return;
  }

  const member = interaction.options.getUser('member', true);
  const selectedClaim = interaction.options.getString('claim', true);
  const claimId = Number(selectedClaim);
  if (!/^[1-9]\d*$/.test(selectedClaim) || !Number.isSafeInteger(claimId)) {
    await interaction.reply({ ...privateMessage, content: 'Select a game from the claim suggestions.' });
    return;
  }
  const markingDocumentId = process.env.GOOGLE_DOC_MARK_CLAIMS === 'true' ? configuredGoogleDocId() : undefined;
  await interaction.deferReply(privateMessage);
  let result = store.restoreClaim(guildId, member.id, claimId, markingDocumentId);
  if (result.kind === 'needs-doc') {
    const { documentId, key } = result;
    let inventory: Awaited<ReturnType<typeof readGoogleInventory>>;
    try {
      inventory = await readGoogleInventory(documentId);
    } catch {
      await interaction.editReply('Couldn’t verify the original Google Doc. Check the bot’s access and try again.');
      return;
    }
    if (!inventory.entries.some(entry => entry.key === key)) {
      await interaction.editReply('Make sure the original key is in the Google Doc and remove the strikethrough from every copy of its row. Then try again.');
      return;
    }
    result = store.restoreClaim(guildId, member.id, claimId, markingDocumentId, { documentId, key });
  }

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
    case 'marking':
      await interaction.editReply('The bot is still waiting to strike through this claim in Google Docs. Once it appears, remove the strikethrough and try again.');
      break;
    case 'needs-doc':
      await interaction.editReply('The claim’s Google Doc changed during verification. Review the entry and try again.');
  }
}

async function configure(interaction: ChatInputCommandInteraction, store: GiveawayStore, guildId: string) {
  const role = interaction.options.getRole('role');
  if (role?.id === guildId) {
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
  const settings = Object.keys(changes).length ? store.updateSettings(guildId, changes) : store.settings(guildId);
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

async function syncDoc(interaction: ChatInputCommandInteraction, store: GiveawayStore, guildId: string) {
  const documentId = configuredGoogleDocId();
  if (!documentId) {
    await interaction.reply({ ...privateMessage, content: 'Set `GOOGLE_DOC_ID` to the ID of the private Google Doc on the bot host.' });
    return;
  }
  await interaction.deferReply(privateMessage);
  let inventory: Awaited<ReturnType<typeof readGoogleInventory>>;
  try {
    inventory = await readGoogleInventory(documentId);
  } catch {
    await interaction.editReply('Couldn’t read the Google Doc. Check that the Docs API is enabled and the bot has access.');
    return;
  }
  const preview = interaction.options.getBoolean('preview') ?? false;
  const { entries, invalidLines, otherPlatformLines, crossedOut } = inventory;
  const counts = store.importInventory(guildId, entries, preview, documentId);
  await interaction.editReply(`${preview ? 'Preview. ' : ''}${importSummary(counts, invalidLines, preview, otherPlatformLines)} ${crossedOut} entries marked used skipped.`);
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
