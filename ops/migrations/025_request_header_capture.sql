-- Copyright (C) 2026-Present ComiCine
-- SPDX-License-Identifier: AGPL-3.0-or-later

-- Capture payloads are encrypted with a one-use key held by the command.
CREATE TABLE IF NOT EXISTS request_header_capture (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL,
  public_key TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  result TEXT
);
