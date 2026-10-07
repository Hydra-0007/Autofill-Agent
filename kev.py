"""Fetching and modelling CISA KEV (Known Exploited Vulnerabilities) records."""
from __future__ import annotations

import urllib.request
from dataclasses import dataclass, field
from typing import Any

import config


@dataclass
class Vulnerability:
    """A single CISA KEV catalog entry (only the fields we care about)."""

    cve_id: str
    vendor_project: str
    product: str
    name: str
    date_added: str
    short_description: str
    required_action: str
    due_date: str
    ransomware_use: str
    notes: str
    cwes: list[str] = field(default_factory=list)

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "Vulnerability":
        return cls(
            cve_id=d.get("cveID", "UNKNOWN"),
            vendor_project=d.get("vendorProject", ""),
            product=d.get("product", ""),
            name=d.get("vulnerabilityName", ""),
            date_added=d.get("dateAdded", ""),
            short_description=d.get("shortDescription", ""),
            required_action=d.get("requiredAction", ""),
            due_date=d.get("dueDate", ""),
            ransomware_use=d.get("knownRansomwareCampaignUse", "Unknown"),
            notes=d.get("notes", ""),
            cwes=d.get("cwes", []) or [],
        )

    @property
    def nvd_url(self) -> str:
        return f"https://nvd.nist.gov/vuln/detail/{self.cve_id}"

    @property
    def is_ransomware(self) -> bool:
        return self.ransomware_use.strip().lower() == "known"


def fetch_catalog() -> list[Vulnerability]:
    """Download the KEV feed and return the list of vulnerabilities.

    Entries are returned newest-first (by dateAdded) so callers can easily
    take the most recent additions.
    """
    req = urllib.request.Request(
        config.KEV_FEED_URL,
        headers={"User-Agent": "kev-telegram-bot/1.0 (+https://github.com)"},
    )
    with urllib.request.urlopen(req, timeout=config.REQUEST_TIMEOUT) as resp:
        import json

        data = json.loads(resp.read().decode("utf-8"))

    vulns = [Vulnerability.from_dict(v) for v in data.get("vulnerabilities", [])]
    # Sort newest-first; dateAdded is ISO yyyy-mm-dd so string sort works.
    vulns.sort(key=lambda v: v.date_added, reverse=True)
    return vulns
