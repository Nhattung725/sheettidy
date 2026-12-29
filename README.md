# SheetTidy

A tiny, zero-upload CSV cleaner that runs 100% inside your browser.

**Your CSV files stay in your browser.** No account, no email collection, no server upload, no build step.

## What it cleans in one click
- Strips hidden UTF-8 BOMs and normalizes line endings
- Auto-detects delimiters (`,`, `;`, Tab, `|`) outside quotes
- Trims whitespace, collapses stray spaces, and flattens multiline cells
- Removes completely empty rows and empty columns
- Renames messy or duplicate headers (`snake_case` or Title Case)
- Removes exact duplicate rows (with optional case-insensitive mode)
- Optional safe date normalization (skips ambiguous dates like `03/04/2026`)
- Optional currency symbol stripping (`$1,250.50` → `1250.50`)
- Formula-injection guard for safer opening in Excel / Google Sheets (headers + cells)
- Exports clean UTF-8 CSV (with optional BOM for Excel Unicode display)

## Privacy
Your CSV files stay in your browser. SheetTidy only sends anonymous usage events and optional survey responses to improve the product. No file contents or personal identifiers are intentionally collected.

- Optional event/feedback endpoint records only allowlisted usage counts (`sample_loaded`, `clean_executed`, `csv_downloaded`, `clean_failed`, `export_failed`) and optional skippable survey answers — never CSV bytes, headers, cell values, emails, raw IPs, `ip_hash`, or User-Agent.
- A random per-tab `session_id` lives in tab RAM only (rotates on new tab/reload, never saved to cookies or `localStorage`) so funnel steps within one tab can be grouped (`unique_sessions` counts tab sessions, not unique users).
- Logs are retained for up to 90 days.

## Run locally
Open `index.html` via any local static server:
`npx serve .`

## Status
Free beta (built by a small team + AI tooling). No waitlist or email signup in this beta; optional batch workflows are only under early consideration based on real usage.
