// sync-status.model.ts
// One document per background sync (e.g. "market-orders:10000002") recording
// how its last runs went.
//
// Why: the market sync once failed silently for weeks while the app kept
// showing weeks-old prices as if they were live. This collection lets the UI
// say exactly how old the prices are, and why they aren't updating.

import mongoose, { Schema, Document } from 'mongoose';

export interface ISyncStatus extends Document {
  /** Which sync this is, e.g. "market-orders:10000002" */
  key: string;
  /** When a run last started (successful or not) */
  lastAttemptAt: Date | null;
  /**
   * When we last CONFIRMED our database matches ESI — either a full rewrite,
   * or ESI telling us nothing changed since then. This is the "prices as of" time.
   */
  lastSuccessAt: Date | null;
  /** When we last actually rewrote the data (not just confirmed it unchanged) */
  lastFullSyncAt: Date | null;
  /** Error message of the most recent failed or partial run (cleared on success) */
  lastError: string | null;
  lastErrorAt: Date | null;
  /** Failed/partial runs in a row — 0 after any success */
  consecutiveFailures: number;
  /** Stats from the last run that fetched data */
  lastDurationMs: number | null;
  lastRowsWritten: number | null;
  lastPagesTotal: number | null;
  lastPagesFailed: number | null;
}

const SyncStatusSchema = new Schema<ISyncStatus>({
  key:                 { type: String, required: true, unique: true },
  lastAttemptAt:       { type: Date, default: null },
  lastSuccessAt:       { type: Date, default: null },
  lastFullSyncAt:      { type: Date, default: null },
  lastError:           { type: String, default: null },
  lastErrorAt:         { type: Date, default: null },
  consecutiveFailures: { type: Number, default: 0 },
  lastDurationMs:      { type: Number, default: null },
  lastRowsWritten:     { type: Number, default: null },
  lastPagesTotal:      { type: Number, default: null },
  lastPagesFailed:     { type: Number, default: null },
});

export const SyncStatus = mongoose.model<ISyncStatus>('SyncStatus', SyncStatusSchema, 'sync_status');
