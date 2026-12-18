import { REST, Routes } from 'discord.js';
import { commands } from './commands.ts';
import { ConfigurationError, readDiscordConfig } from './config.ts';

try {
  const { token, applicationId, guildId } = readDiscordConfig();
  const rest = new REST().setToken(token);
  await rest.put(Routes.applicationGuildCommands(applicationId, guildId), {
    body: commands.map(command => command.toJSON()),
  });
  console.log(`Registered ${commands.length} giveaway commands in guild ${guildId}.`);
} catch (error) {
  console.error(error instanceof ConfigurationError ? error.message :
    'Command registration failed. Check the application and guild IDs, bot token, installation, and network.');
  process.exitCode = 1;
}
