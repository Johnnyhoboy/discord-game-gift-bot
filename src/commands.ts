import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';

export const commands = [
  new SlashCommandBuilder()
    .setName('mains-roll')
    .setDescription('Roll for a Steam game or reopen your current offer'),
  new SlashCommandBuilder()
    .setName('mains-role')
    .setDescription('Get help with Steam giveaway delivery')
    .addSubcommand(command => command.setName('retry-dm').setDescription('Retry delivery of your oldest pending Steam key')),
  new SlashCommandBuilder()
    .setName('gift-bot-admin')
    .setDescription('Manage the Steam giveaway')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand(command => command.setName('configure').setDescription('View or update giveaway settings')
      .addRoleOption(option => option.setName('role').setDescription('Role eligible to roll'))
      .addIntegerOption(option => option.setName('cooldown-hours').setDescription('Hours between rolls')
        .setMinValue(1).setMaxValue(8760))
      .addIntegerOption(option => option.setName('offer-minutes').setDescription('Minutes to accept or reroll an offer')
        .setMinValue(1).setMaxValue(1440))
      .addIntegerOption(option => option.setName('rerolls').setDescription('Maximum rerolls per offer (0 disables)')
        .setMinValue(0))
      .addBooleanOption(option => option.setName('paused').setDescription('Pause new rolls and rerolls')))
    .addSubcommand(command => command.setName('add-keys').setDescription('Add one or more keys through a private form'))
    .addSubcommand(command => command.setName('inventory').setDescription('View inventory and pending delivery counts'))
    .addSubcommand(command => command.setName('reset').setDescription('Reset a member’s roll cooldown and rerolls')
      .addUserOption(option => option.setName('member').setDescription('Member whose roll to reset').setRequired(true)))
    .addSubcommand(command => command.setName('restore-key').setDescription('Return an unused claimed Steam key to the giveaway')
      .addUserOption(option => option.setName('member').setDescription('Member who claimed the game').setRequired(true))
      .addStringOption(option => option.setName('claim').setDescription('Search for a game and pick the member’s claim')
        .setMaxLength(100).setAutocomplete(true).setRequired(true))
      .addBooleanOption(option => option.setName('unused').setDescription('Confirm the Steam key has never been redeemed').setRequired(true)))
    .addSubcommand(command => command.setName('sync-doc').setDescription('Import keys from the configured private Google Doc')
      .addBooleanOption(option => option.setName('preview').setDescription('Check the import without adding keys'))),
];
