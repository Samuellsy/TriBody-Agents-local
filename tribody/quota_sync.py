"""Periodic quota refresh, with a burn-rate estimate between real syncs.

No provider exposes every subscription's remaining percentage, so this module
does three things:

1. When a role has a real source configured it refreshes from that API every
   `interval_hours`: the DeepSeek platform balance, or any OpenAI-compatible
   key pool that serves `/dashboard/billing/*` (the executor route does).
2. Between syncs it decays the last measured percentage by the recorded burn
   rate, and labels the result `estimated` so the UI never claims it is
   measured.
3. Unconfigured roles stay `unconfigured`; nothing here invents a number.

Roles that run inside Antigravity (Hub / Supervisors) have no public quota API,
so they keep reporting `unconfigured` instead of a fabricated percentage.
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DEFAULTS = {
    "enabled": True,
    "interval_hours": 6.0,
    # Currency baseline: how much balance equals 100% for that role.
    "baselines": {},
    "providers": {},
}

DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance"
BILLING_WINDOW_LABEL = "balance"


def settings_of(config: dict[str, Any]) -> dict[str, Any]:
    raw = config.get("quota_sync") if isinstance(config, dict) else None
    merged = dict(DEFAULTS)
    if isinstance(raw, dict):
        merged.update(raw)
    return merged


def _age_hours(synced_at: str | None, now: float) -> float | None:
    if not synced_at:
        return None
    try:
        from datetime import datetime, timezone

        stamp = datetime.fromisoformat(str(synced_at).replace("Z", "+00:00"))
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=timezone.utc)
        return max(0.0, (now - stamp.timestamp()) / 3600.0)
    except ValueError:
        return None


def estimate_pct(remaining: float | None, burn_per_hour: float | None, hours: float | None) -> float | None:
    """Decay a measured percentage by the observed burn rate."""
    if remaining is None or hours is None:
        return None
    burn = burn_per_hour if isinstance(burn_per_hour, (int, float)) else 0.0
    return max(0.0, min(100.0, float(remaining) - float(burn) * float(hours)))


def fetch_deepseek_balance(api_key: str, timeout: float = 15.0) -> float | None:
    """Return the DeepSeek platform balance for `api_key`, or None."""
    if not api_key:
        return None
    req = urllib.request.Request(DEEPSEEK_BALANCE_URL, headers={"Authorization": f"Bearer {api_key}"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8", errors="replace"))
    except (urllib.error.URLError, ValueError, OSError):
        return None
    infos = payload.get("balance_infos") if isinstance(payload, dict) else None
    if not isinstance(infos, list):
        return None
    total = 0.0
    seen = False
    for info in infos:
        if not isinstance(info, dict):
            continue
        try:
            total += float(info.get("total_balance") or 0)
            seen = True
        except (TypeError, ValueError):
            continue
    return total if seen else None


def _percent_from_balance(balance: float, baseline: Any) -> float | None:
    try:
        full = float(baseline)
    except (TypeError, ValueError):
        return None
    if full <= 0:
        return None
    return max(0.0, min(100.0, balance / full * 100.0))


def _get_json(url: str, api_key: str, timeout: float) -> Any:
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {api_key}"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def fetch_openai_billing(base_url: str, api_key: str, timeout: float = 15.0,
                         now: datetime | None = None) -> dict[str, float] | None:
    """Remaining percentage from an OpenAI-compatible billing endpoint.

    Key pools that sit behind an OpenAI-compatible API (the executor route on
    this machine) expose the classic dashboard routes:

        GET /dashboard/billing/subscription  -> hard_limit_usd
        GET /dashboard/billing/usage         -> total_usage (cents)

    so the remaining share can be measured instead of guessed.
    """
    if not base_url or not api_key:
        return None
    base = base_url.rstrip("/")
    today = now or datetime.now(timezone.utc)
    start = today.replace(day=1).strftime("%Y-%m-%d")
    end = today.strftime("%Y-%m-%d")
    try:
        sub = _get_json(f"{base}/dashboard/billing/subscription", api_key, timeout)
        usage = _get_json(f"{base}/dashboard/billing/usage?start_date={start}&end_date={end}",
                          api_key, timeout)
    except (urllib.error.URLError, ValueError, OSError):
        return None
    if not isinstance(sub, dict) or not isinstance(usage, dict):
        return None
    try:
        limit = float(sub.get("hard_limit_usd") or 0)
        used_cents = float(usage.get("total_usage") or 0)
    except (TypeError, ValueError):
        return None
    if limit <= 0:
        return None
    used = used_cents / 100.0
    remaining = max(0.0, min(100.0, (limit - used) / limit * 100.0))
    return {"remaining_pct": remaining, "used_usd": used, "limit_usd": limit}


def _read_env_file(path: Path, name: str) -> str:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    pattern = re.compile(
        r"^\s*(?:set\s+)?[\"']?" + re.escape(name) + r"[\"']?\s*=\s*[\"']?([^\"'\r\n]*)",
        re.IGNORECASE,
    )
    for line in text.splitlines():
        match = pattern.match(line)
        if match:
            return match.group(1).strip()
    return ""


def resolve_provider_key(provider: dict[str, Any], data_dir: Any = None) -> str:
    """Resolve a provider key from the environment, then the local env file.

    Keys stay out of `config.json`: the config names the environment variable,
    and the value comes from the process environment or (for the detached
    server) the local `data/dsh-env.cmd` overlay.
    """
    name = str(provider.get("api_key_env") or "").strip()
    if name:
        value = os.environ.get(name, "").strip()
        if value:
            return value
        if data_dir:
            file_value = _read_env_file(Path(data_dir) / "dsh-env.cmd", name)
            if file_value:
                return file_value
    return str(provider.get("api_key") or "").strip()


def sync_once(store, config: dict[str, Any], now: float | None = None) -> dict[str, Any]:
    """Refresh every role whose last reading is older than the interval.

    Returns a small report so the caller (server thread or CLI) can log it.
    """
    settings = settings_of(config)
    if not settings.get("enabled", True):
        return {"ok": True, "skipped": "disabled"}
    now_ts = time.time() if now is None else float(now)
    interval = float(settings.get("interval_hours") or 6.0)
    providers = settings.get("providers") if isinstance(settings.get("providers"), dict) else {}
    baselines = settings.get("baselines") if isinstance(settings.get("baselines"), dict) else {}

    quotas = store.get_quotas()
    report: dict[str, Any] = {"ok": True, "interval_hours": interval, "roles": {}}
    for role, entry in (quotas or {}).items():
        if not isinstance(entry, dict):
            continue
        provider = providers.get(role) if isinstance(providers.get(role), dict) else {}
        age = _age_hours(entry.get("synced_at"), now_ts)
        due = age is None or age >= interval
        # A role that has a provider but no reading yet must not wait for its
        # seed timestamp to age out; fetch it on the first pass.
        if provider and entry.get("source") in (None, "unconfigured"):
            due = True
        if not due:
            report["roles"][role] = {"action": "fresh", "age_hours": round(age, 2)}
            continue

        provider_type = str(provider.get("type") or "").strip()
        if provider_type == "deepseek_balance":
            api_key = str(provider.get("api_key") or "")
            balance = fetch_deepseek_balance(api_key) if api_key else None
            if balance is not None:
                pct = _percent_from_balance(balance, baselines.get(role))
                if pct is not None:
                    store.set_quota(
                        role,
                        remaining_pct=round(pct, 1),
                        burn_rate_pct_per_h=entry.get("burn_rate_pct_per_h"),
                        window_label=entry.get("window_label") or BILLING_WINDOW_LABEL,
                        resets_at=entry.get("resets_at"),
                        source="measured",
                    )
                    report["roles"][role] = {"action": "measured", "remaining_pct": round(pct, 1), "balance": balance}
                    continue
        elif provider_type in ("openai_billing", "keypool_billing"):
            api_key = resolve_provider_key(provider, getattr(store, "data_dir", None))
            billing = fetch_openai_billing(str(provider.get("base_url") or ""), api_key) if api_key else None
            if billing:
                store.set_quota(
                    role,
                    remaining_pct=round(billing["remaining_pct"], 1),
                    burn_rate_pct_per_h=entry.get("burn_rate_pct_per_h"),
                    window_label=BILLING_WINDOW_LABEL,
                    resets_at=entry.get("resets_at"),
                    source="measured",
                )
                report["roles"][role] = {
                    "action": "measured",
                    "source": "billing",
                    "remaining_pct": round(billing["remaining_pct"], 1),
                    "used_usd": round(billing["used_usd"], 2),
                    "limit_usd": round(billing["limit_usd"], 2),
                }
                continue

        # No live source: decay the last reading instead of leaving it frozen.
        decayed = estimate_pct(entry.get("remaining_pct"), entry.get("burn_rate_pct_per_h"), age)
        if decayed is None:
            report["roles"][role] = {"action": "unconfigured"}
            continue
        store.set_quota(
            role,
            remaining_pct=round(decayed, 1),
            burn_rate_pct_per_h=entry.get("burn_rate_pct_per_h"),
            window_label=entry.get("window_label") or "estimated",
            resets_at=entry.get("resets_at"),
            source="estimated",
        )
        report["roles"][role] = {"action": "estimated", "remaining_pct": round(decayed, 1), "age_hours": round(age or 0, 2)}
    return report