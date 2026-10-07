"""Turning a Vulnerability into a nicely formatted Telegram (HTML) message."""
from __future__ import annotations

import html

from kev import Vulnerability


def _esc(text: str) -> str:
    """Escape text for Telegram HTML parse mode."""
    return html.escape(text or "", quote=False)


def format_alert(v: Vulnerability) -> str:
    """Build an HTML message for a single KEV entry.

    Example output (rendered):
        🚨 CVE-2026-88779
        Citrix NetScaler Improper Restriction ...
        🏢 Vendor: Citrix — NetScaler
        📅 Added: 2026-10-04 | ⏰ Due: 2026-10-07
        💥 Ransomware: Unknown
        📝 <description>
        🛠 Action: <required action>
        🔗 https://nvd.nist.gov/vuln/detail/CVE-2026-88779
    """
    header_icon = "🧨" if v.is_ransomware else "🚨"
    ransom_line = (
        "💥 <b>Known ransomware use!</b>"
        if v.is_ransomware
        else f"💥 Ransomware: {_esc(v.ransomware_use)}"
    )

    lines = [
        f"{header_icon} <b>{_esc(v.cve_id)}</b>",
        f"<i>{_esc(v.name)}</i>",
        "",
        f"🏢 <b>Vendor:</b> {_esc(v.vendor_project)} — {_esc(v.product)}",
        f"📅 <b>Added:</b> {_esc(v.date_added)}   ⏰ <b>Due:</b> {_esc(v.due_date)}",
        ransom_line,
        "",
        f"📝 {_esc(v.short_description)}",
        "",
        f"🛠 <b>Action:</b> {_esc(v.required_action)}",
        "",
        f'🔗 <a href="{_esc(v.nvd_url)}">View on NVD</a>',
    ]
    return "\n".join(lines)


def format_summary(count: int, catalog_version: str) -> str:
    """A short header message sent before a batch of alerts."""
    plural = "vulnerability" if count == 1 else "vulnerabilities"
    return (
        f"🛡 <b>CISA KEV update</b>\n"
        f"Catalog <code>{_esc(catalog_version)}</code> — "
        f"<b>{count}</b> new exploited {plural} detected."
    )
