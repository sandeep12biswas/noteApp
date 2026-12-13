-- Cloud attachment cleanup (#59): attachment files (`blobs/<sha256>.enc`)
-- that nothing references any more, and since when this device has seen
-- them unreferenced. After a grace period a sync cycle deletes them from
-- the cloud (`sync::gc_blobs`). Device-local bookkeeping: never synced.
CREATE TABLE sync_blob_orphans (
  sha256 TEXT PRIMARY KEY,
  since INTEGER NOT NULL
);

-- When this device last looked for unreferenced blobs (ms), so the check
-- runs at most daily.
ALTER TABLE sync_settings ADD COLUMN blobs_gc_at INTEGER;
