-- Copyright (C) 2026-Present ComiCine
-- SPDX-License-Identifier: AGPL-3.0-or-later

ALTER TABLE request_header_capture ADD COLUMN target_hash TEXT;
ALTER TABLE request_header_capture ADD COLUMN capture_until INTEGER;
ALTER TABLE request_header_capture ADD COLUMN capture_count INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS request_header_capture_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nonce TEXT NOT NULL,
  result TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_header_capture_items_nonce ON request_header_capture_items(nonce, id);
CREATE INDEX IF NOT EXISTS idx_header_capture_items_expiry ON request_header_capture_items(expires_at);
