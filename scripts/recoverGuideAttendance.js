'use strict';

// Run with the main bot stopped, especially before --apply.
//   node scripts/recoverGuideAttendance.js --dry-run
//   node scripts/recoverGuideAttendance.js --apply
require('dotenv').config();
const { Client, GatewayIntentBits } = require('discord.js');
const { recoverGuideAttendance } = require('../staff/staffLogListener');

const args = process.argv.slice(2);
if (args.some(a => !['--dry-run', '--apply'].includes(a)) ||
    (args.includes('--dry-run') && args.includes('--apply'))) {
  console.error('Usage: node scripts/recoverGuideAttendance.js [--dry-run | --apply]');
  process.exitCode = 1;
} else if (!process.env.TOKEN) {
  console.error('Missing TOKEN in environment/.env');
  process.exitCode = 1;
} else {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  });
  (async () => {
    try {
      await client.login(process.env.TOKEN);
      const result = await recoverGuideAttendance(client, { dryRun: !args.includes('--apply') });
      console.log('[Guide attendance recovery]', JSON.stringify(result, null, 2));
      console.log(result.dryRun ? 'Dry run: no JSON files changed.'
        : 'Recovery complete. Restart SummitBot to refresh affected weekly reports.');
    } catch (error) {
      console.error('[Guide attendance recovery] FAILED:', error);
      process.exitCode = 1;
    } finally {
      client.destroy();
    }
  })();
}
