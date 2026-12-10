# Copyright (C) 2026-Present ComiCine
# SPDX-License-Identifier: AGPL-3.0-or-later
# Section 7 additional terms apply when the work is used under GNU AGPL v3.
# See ADDITIONAL_TERMS.txt.

import subprocess
from pathlib import Path


def test_currency_quotes_and_dates_with_live_and_cached_rates():
    root = Path(__file__).resolve().parents[1]
    subprocess.run(
        ["node", "tests/fixtures/services_currency_harness.cjs"],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    )
