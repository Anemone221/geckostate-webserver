// sync-lp-offers.ts
// CLI entry point for refreshing LP store offers from ESI right now, instead
// of waiting for the daily 12:30 UTC job.
//
// LP store contents come from ESI, NOT the SDE. The SDE import only provides
// the list of NPC corporations (plus items/blueprints) — so after an EVE patch,
// run the SDE import first, then this.
//
// Usage (from the backend/ directory):
//   npm run sync:lp-offers                 (dev — runs the TypeScript directly)
//
// Inside the Docker container:
//   docker compose exec backend npm run sync:lp-offers:prod
//
// Safe to re-run any time: offers are upserted, and offers CCP removed from a
// store are deleted.

import mongoose from 'mongoose';
import { config } from '../config';
import { redactMongoUri } from '../utils/redact';
import { syncLpOffers } from '../services/esi.service';

async function main(): Promise<void> {
  console.log('========================================');
  console.log('  LP Store Offers Sync');
  console.log('========================================\n');

  console.log(`Connecting to MongoDB: ${redactMongoUri(config.mongoUri)}`);
  await mongoose.connect(config.mongoUri);
  console.log('Connected.\n');

  try {
    await syncLpOffers();
    console.log('\n✓ LP offers sync complete.');
  } catch (err) {
    console.error('\n✗ LP offers sync failed:');
    console.error(err);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    console.log('Disconnected from MongoDB.');
  }
}

main();
