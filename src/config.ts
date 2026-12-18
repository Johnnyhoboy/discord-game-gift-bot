export class ConfigurationError extends Error {}

export function readGuildId() {
  return requiredId('DISCORD_GUILD_ID');
}

export function readDiscordConfig() {
  const token = process.env.DISCORD_TOKEN?.trim();
  if (!token) throw new ConfigurationError('Set DISCORD_TOKEN before starting the bot.');
  return {
    token,
    applicationId: requiredId('DISCORD_APPLICATION_ID'),
    guildId: readGuildId(),
  };
}

export function databasePath() {
  return process.env.GIVEAWAY_DB_PATH?.trim() || './data/development.sqlite';
}

function requiredId(name: string) {
  const value = process.env[name]?.trim();
  if (!value || !/^\d{17,20}$/.test(value)) {
    throw new ConfigurationError(`Set ${name} to the Discord ID.`);
  }
  return value;
}
