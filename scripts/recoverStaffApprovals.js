'use strict';

// Run with the main bot STOPPED (especially --apply).
//   node scripts/recoverStaffApprovals.js --dry-run
//   node scripts/recoverStaffApprovals.js --apply
// Existing pending/needs-review records only; no historical S&R import.

require('dotenv').config();
const { Client, GatewayIntentBits } = require('discord.js');
const { recoverStaffApprovals } = require('../staff/staffLogListener');

const args = process.argv.slice(2);
if (args.some(a => !['--dry-run', '--apply'].includes(a)) ||
    (args.includes('--apply') && args.includes('--dry-run'))) {
  console.error('Usage: node scripts/recoverStaffApprovals.js [--dry-run | --apply]');
  process.exitCode = 1;
} else if (!process.env.TOKEN) {
  console.error('Missing TOKEN in environment/.env');
  process.exitCode = 1;
} else {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent],
  });
  (async () => {
    try {
      await client.login(process.env.TOKEN);
      const result = await recoverStaffApprovals(client, { dryRun: !args.includes('--apply') });
      console.log('[Staff approval recovery]', JSON.stringify(result, null, 2));
      if (result.dryRun) console.log('Dry run: no JSON files were changed.');
      else console.log('Recovery complete. Restart SummitBot to refresh affected weekly reports.');
    } catch (err) {
      console.error('[Staff approval recovery] FAILED:', err);
      process.exitCode = 1;
    } finally {
      client.destroy();
    }
  })();
}
