import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';
import type { Interaction } from 'discord.js';
import { ConfigurationError, databasePath, readDiscordConfig } from './config.ts';
import { handleInteraction } from './giveaway.ts';
import { GiveawayStore } from './store.ts';

try {
  const { token, guildId } = readDiscordConfig();
  const store = new GiveawayStore(databasePath());
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const inFlight = new Set<Promise<void>>();
  let stopping = false;

  client.once(Events.ClientReady, () => console.log(`Giveaway bot ready for guild ${guildId}.`));
  client.on(Events.Error, () => console.error('The Discord client reported an error.'));
  client.on(Events.InteractionCreate, interaction => {
    if (stopping) return;
    const work = handleInteraction(interaction, store, guildId).catch(() => reportFailure(interaction));
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
  });

  async function stop() {
    if (stopping) return;
    stopping = true;
    await Promise.allSettled(inFlight);
    await client.destroy();
    store.close();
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
  const content = 'The giveaway couldn’t finish that action. Try again. For an accepted game, use `/giveaway retry-dm`.';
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
