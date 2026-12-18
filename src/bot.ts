import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';
import type { Interaction } from 'discord.js';
import { ConfigurationError, databasePath, readDiscordConfig } from './config.ts';
import { handleInteraction } from './giveaway.ts';
import { configuredGoogleDocId, markGoogleDocClaims, withGoogleInventory } from './google-doc.ts';
import { GiveawayStore } from './store.ts';

try {
  const { token, guildId } = readDiscordConfig();
  const store = new GiveawayStore(databasePath());
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const inFlight = new Set<Promise<void>>();
  const googleDocId = process.env.GOOGLE_DOC_MARK_CLAIMS === 'true' ? configuredGoogleDocId() : undefined;
  let stopping = false;
  let claimMarkTimer: ReturnType<typeof setInterval> | undefined;
  let claimMarkWork: Promise<void> | undefined;
  let reportedClaimMarkFailure = false;

  client.once(Events.ClientReady, () => {
    console.log(`Giveaway bot ready for guild ${guildId}.`);
    if (googleDocId) {
      queueClaimMarks();
      claimMarkTimer = setInterval(queueClaimMarks, 60_000);
    }
  });
  client.on(Events.Error, () => console.error('The Discord client reported an error.'));
  client.on(Events.InteractionCreate, interaction => {
    if (stopping) return;
    const work = handleInteraction(interaction, store, guildId, record => console.log(JSON.stringify(record)))
      .catch(() => reportFailure(interaction));
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
  });

  async function stop() {
    if (stopping) return;
    stopping = true;
    clearInterval(claimMarkTimer);
    await Promise.allSettled([...inFlight, claimMarkWork]);
    await client.destroy();
    store.close();
  }

  function queueClaimMarks() {
    if (stopping || !googleDocId || claimMarkWork) return;
    const documentId = googleDocId;
    claimMarkWork = withGoogleInventory(async () => {
      const pending = store.pendingGoogleDocClaims(guildId, documentId);
      if (!pending.length) return;
      const marked = await markGoogleDocClaims(documentId, new Set(pending.map(claim => claim.key)));
      if (marked.size) store.finishGoogleDocClaims(documentId, pending.filter(claim => marked.has(claim.key)).map(claim => claim.id));
      reportedClaimMarkFailure = false;
    }).catch(() => {
      if (!reportedClaimMarkFailure) console.error('Could not mark claimed keys in Google Docs. Will retry.');
      reportedClaimMarkFailure = true;
    }).finally(() => { claimMarkWork = undefined; });
  }

  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
  try {
    await client.login(token);
  } catch (error) {
    await stop();
    throw error;
  }
} catch (error) {
  console.error(error instanceof ConfigurationError ? error.message :
    'The bot failed to start. Check the Discord token, network, and database path.');
  process.exitCode = 1;
}

async function reportFailure(interaction: Interaction) {
  console.error(`Giveaway interaction ${interaction.id} failed.`);
  if (!interaction.isRepliable()) return;
  const content = 'The giveaway couldn’t finish that action. Try again. For an accepted game, use `/mains-role retry-dm`.';
  try {
    if (interaction.deferred && !interaction.isButton()) {
      await interaction.editReply(content);
    } else if (interaction.deferred || interaction.replied) {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
  } catch {
    console.error(`Could not send an error reply for interaction ${interaction.id}.`);
  }
}
