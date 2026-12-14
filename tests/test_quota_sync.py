"""Quota sync: real provider when configured, burn-rate estimate in between."""
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from tribody.quota_sync import (
    estimate_pct,
    fetch_deepseek_balance,
    fetch_openai_billing,
    resolve_provider_key,
    sync_once,
)
from tribody.store import TriBodyStore


class EstimateTests(unittest.TestCase):
    def test_decays_by_burn_rate(self):
        self.assertEqual(estimate_pct(80, 2.0, 5), 70.0)

    def test_never_below_zero(self):
        self.assertEqual(estimate_pct(5, 10.0, 3), 0.0)

    def test_missing_inputs_stay_unknown(self):
        self.assertIsNone(estimate_pct(None, 1.0, 2))
        self.assertIsNone(estimate_pct(50, 1.0, None))


class BillingProviderTests(unittest.TestCase):
    def test_remaining_pct_from_openai_billing(self):
        responses = [
            {"hard_limit_usd": 1000},
            {"total_usage": 25000.0},  # cents -> 250 USD used
        ]
        with patch("tribody.quota_sync._get_json", side_effect=responses):
            result = fetch_openai_billing("https://pool.example/v1", "sk-test")
        self.assertIsNotNone(result)
        self.assertAlmostEqual(result["remaining_pct"], 75.0, places=1)
        self.assertAlmostEqual(result["used_usd"], 250.0, places=2)
        self.assertAlmostEqual(result["limit_usd"], 1000.0, places=2)

    def test_missing_key_or_zero_limit_is_unknown(self):
        self.assertIsNone(fetch_openai_billing("https://pool.example/v1", ""))
        with patch("tribody.quota_sync._get_json", side_effect=[{"hard_limit_usd": 0}, {"total_usage": 1}]):
            self.assertIsNone(fetch_openai_billing("https://pool.example/v1", "sk-test"))

    def test_key_resolves_from_local_env_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "dsh-env.cmd").write_text('set "XTHK_API_KEY=sk-local"\n', encoding="utf-8")
            provider = {"api_key_env": "XTHK_API_KEY"}
            self.assertEqual(resolve_provider_key(provider, tmp), "sk-local")

    def test_configured_role_is_fetched_despite_a_fresh_seed(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = TriBodyStore(Path(tmp))
            store.set_quota(role="executor", remaining_pct=None, source="unconfigured")
            config = {"quota_sync": {"interval_hours": 6, "providers": {
                "executor": {"type": "openai_billing", "base_url": "https://pool.example/v1", "api_key": "sk-test"},
            }}}
            with patch("tribody.quota_sync.fetch_openai_billing",
                       return_value={"remaining_pct": 91.5, "used_usd": 85.0, "limit_usd": 1000.0}):
                report = sync_once(store, config)
            self.assertEqual(report["roles"]["executor"]["action"], "measured")
            quota = store.get_quotas()["executor"]
            self.assertEqual(quota["source"], "measured")
            self.assertEqual(quota["window_label"], "balance")
            self.assertAlmostEqual(quota["remaining_pct"], 91.5, places=1)
            self.assertEqual(report["roles"]["executor"]["source"], "billing")


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = TriBodyStore(Path(self.tmp.name))

    def tearDown(self):
        self.tmp.cleanup()

    def test_unconfigured_roles_are_left_alone(self):
        report = sync_once(self.store, {"quota_sync": {"interval_hours": 6}})
        self.assertEqual(report["roles"]["hub"]["action"], "unconfigured")
        self.assertIsNone(self.store.get_quotas()["hub"]["remaining_pct"])

    def test_old_measurement_decays_and_is_marked_estimated(self):
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 8 * 3600))
        self.store.set_quota(role="executor", remaining_pct=80, burn_rate_pct_per_h=2.0,
                             window_label="5h window", source="cli", synced_at=stamp)
        report = sync_once(self.store, {"quota_sync": {"interval_hours": 6}})
        self.assertEqual(report["roles"]["executor"]["action"], "estimated")
        quota = self.store.get_quotas()["executor"]
        self.assertEqual(quota["source"], "estimated")
        self.assertAlmostEqual(quota["remaining_pct"], 64.0, delta=0.5)

    def test_fresh_measurement_is_not_touched(self):
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 600))
        self.store.set_quota(role="hub", remaining_pct=70, burn_rate_pct_per_h=1.0,
                             window_label="7d", source="cli", synced_at=stamp)
        report = sync_once(self.store, {"quota_sync": {"interval_hours": 6}})
        self.assertEqual(report["roles"]["hub"]["action"], "fresh")
        self.assertEqual(self.store.get_quotas()["hub"]["remaining_pct"], 70)

    def test_disabled_sync_is_a_noop(self):
        report = sync_once(self.store, {"quota_sync": {"enabled": False}})
        self.assertEqual(report, {"ok": True, "skipped": "disabled"})

    def test_balance_fetch_without_key(self):
        self.assertIsNone(fetch_deepseek_balance(""))


if __name__ == "__main__":
    unittest.main()