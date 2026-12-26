---
name: quota-report
description: Export Antigravity historical token usage and live dual-pool quota as Markdown + CSV on demand (supports Windows, macOS, Linux, and merged Windows + WSL2). Zero background daemon or idle memory usage.
---

# Quota Report（按需导出 Antigravity 历史用量）

Zero background processes and zero idle memory. Runs a fast read-only scan only when the user asks to check or export usage.

## Execution Steps

1. Choose `--days` based on the user request (default `7`; use `14` for two weeks, `30` for one month, `0` for all available history).
2. Run the bundled exporter script:
   - **Windows (PowerShell)**:
     ```powershell
     node "$env:USERPROFILE\.gemini\config\skills\quota-report\scripts\export-usage.mjs" --days 7
     ```
   - **macOS / Linux / WSL2**:
     ```bash
     node ~/.gemini/config/skills/quota-report/scripts/export-usage.mjs --days 7
     ```
   - Append `--no-quota` to skip the online `agy usage --json` call for an offline instant scan.
   - Append `--out <dir>` (or set `AGY_QUOTA_REPORT_DIR`) to customize where `.md` and `.csv` reports are written (defaults to `<os.tmpdir()>/agy-quota-reports`).
3. Present a concise summary table to the user along with clickable paths to the exported Markdown and CSV files.
