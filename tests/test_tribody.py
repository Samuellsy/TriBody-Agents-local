"""Unit tests for TriBody routing, gate ledger, inbox collector, orbit projection, verification, and server API."""

from __future__ import annotations

import datetime as dt
import contextlib
import json
import os
import shutil
import sys
import subprocess
import uuid
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock, patch
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

from tribody.collectors import InboxCollector, collect_local_sessions_metadata
from tribody.config import load_config, save_config
from tribody.demo import build_demo_snapshot, build_demo_tokens
from tribody.executor import dispatch_to_executor
from tribody.orbit import project_orbit
from tribody.routing import evaluate_routing, reserve_advisor_gate
from tribody.server import TriBodyApp, make_handler
from tribody.store import TriBodyStore
from tribody.task_scope import (
    derive_task_scope,
    normalize_initiator,
    supervisor_review,
    task_progress,
)
from tribody.verify import create_receipt, verify_receipt

_TMP_ROOT = Path(__file__).resolve().parent.parent / ".tmp-tests"


@contextlib.contextmanager
def local_temp_dir():
    """Plain checkout-local scratch dir; confined runners deny tempfile DACLs."""
    _TMP_ROOT.mkdir(parents=True, exist_ok=True)
    path = _TMP_ROOT / f"tribody-{uuid.uuid4().hex[:10]}"
    path.mkdir()
    try:
        yield path
    finally:
        shutil.rmtree(path, ignore_errors=True)


class TriBodyCoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = local_temp_dir()
        self.data_dir = self._tmp.__enter__()
        self.store = TriBodyStore(self.data_dir)
        self.config = load_config(self.data_dir)

    def tearDown(self) -> None:
        self._tmp.__exit__(None, None, None)

    def test_dynamic_routing_tiers(self) -> None:
        now = dt.datetime.now(dt.timezone.utc)
        iso = now.isoformat().replace("+00:00", "Z")

        q = {
            "hub": {"remaining_pct": 80.0, "synced_at": iso},
            "executor": {"remaining_pct": 70.0, "synced_at": iso},
            "advisor": {"remaining_pct": 60.0, "synced_at": iso},
        }
        r = evaluate_routing(q, [], self.config, now=now)
        self.assertEqual(r["tier"], "standard_3track")
        self.assertEqual(r["gate_budget"]["limit"], 3)

        q["executor"]["remaining_pct"] = 12.0
        r2 = evaluate_routing(q, [], self.config, now=now)
        self.assertEqual(r2["tier"], "executor_recovery")

        q["executor"]["remaining_pct"] = 65.0
        q["hub"]["remaining_pct"] = 18.0
        r3 = evaluate_routing(q, [], self.config, now=now)
        self.assertEqual(r3["tier"], "advisor_thin_hub")

        q["advisor"]["remaining_pct"] = 22.0
        r4 = evaluate_routing(q, [], self.config, now=now)
        self.assertEqual(r4["tier"], "hub_thin_breaker")
        self.assertEqual(r4["gate_budget"]["limit"], 0)

    def test_advisor_gate_idempotency_and_cap(self) -> None:
        self.store.set_quota("advisor", remaining_pct=85.0)
        r1 = reserve_advisor_gate(self.store, "ev-1", "visual_or_tone", "Check dark theme")
        self.assertTrue(r1["allowed"])
        self.assertEqual(r1["budget"]["remaining"], 2)

        dup = reserve_advisor_gate(self.store, "ev-1", "visual_or_tone")
        self.assertFalse(dup["allowed"])
        self.assertEqual(dup["code"], "duplicate_event_id")

        self.assertTrue(reserve_advisor_gate(self.store, "ev-2", "major_plan_fork")["allowed"])
        self.assertTrue(reserve_advisor_gate(self.store, "ev-3", "rework_arbitration")["allowed"])

        r4 = reserve_advisor_gate(self.store, "ev-4", "visual_or_tone")
        self.assertFalse(r4["allowed"])
        self.assertEqual(r4["code"], "budget_exhausted")

    def test_orbit_projection_includes_satellites_links_and_resets(self) -> None:
        snap = build_demo_snapshot(self.config)
        orbit = project_orbit(snap)
        self.assertTrue(orbit["is_demo"])
        self.assertEqual(len(orbit["nodes"]), 3)
        by_id = {n["id"]: n for n in orbit["nodes"]}
        self.assertGreaterEqual(by_id["executor"]["concurrent"], 2)
        self.assertIsNotNone(by_id["hub"]["resets_at"])
        self.assertTrue(any(l["source"] == "hub" and l["target"] == "executor" and l["active"] for l in orbit["links"]))

        tokens = build_demo_tokens(14)
        self.assertEqual(len(tokens["series"]), 14)
        self.assertAlmostEqual(sum(tokens["shares"].values()), 1.0, places=5)

    def test_zero_permission_inbox_collector(self) -> None:
        inbox = InboxCollector(self.store)
        event_file = self.data_dir / "inbox" / "01-batch.json"
        event_file.write_text(json.dumps([
            {"type": "quota", "role": "executor", "remaining_pct": 55.5, "burn_rate_pct_per_h": 6.1},
            {"type": "session", "session_id": "S-INBOX", "role": "executor", "label": "Inbox worker", "status": "running"},
            {"type": "dispatch", "source": "hub", "target": "executor", "summary": "Inbox dispatch", "status": "active"},
            {"type": "task", "title": "Inbox tracked task", "owner": "executor", "stage": "execute", "progress": 72},
        ]), encoding="utf-8")

        applied = inbox.poll(min_interval_sec=0)
        self.assertEqual(applied, 4)
        self.assertFalse(event_file.exists())
        self.assertEqual(self.store.get_quotas()["executor"]["remaining_pct"], 55.5)
        self.assertEqual(len(self.store.get_tasks()), 1)
        self.assertEqual(self.store.get_tasks()[0]["progress"], 72)

    def test_deterministic_receipt_verification(self) -> None:
        ws = self.data_dir / "sample_repo"
        ws.mkdir()
        (ws / "test_ok.py").write_text(
            "import unittest\nclass T(unittest.TestCase):\n def test_a(self): self.assertEqual(2+2, 4)\n",
            encoding="utf-8",
        )
        receipt_path = self.data_dir / "receipt.json"
        create_receipt(
            workspace=ws,
            task_id="T-VERIFY",
            commands=["python3 -m unittest discover -s ."],
            output_path=receipt_path,
        )
        verdict = verify_receipt(receipt_path)
        self.assertEqual(verdict["verdict"], "PASS")
        self.assertTrue(verdict["hash_matches_before"])
        self.assertTrue(verdict["clean_tree_after"])

        (ws / "test_ok.py").write_text("# modified\n", encoding="utf-8")
        verdict2 = verify_receipt(receipt_path)
        self.assertEqual(verdict2["verdict"], "FAIL")
        self.assertFalse(verdict2["hash_matches_before"])

    def test_windows_powershell_scripts_array_safety(self) -> None:
        root = Path(__file__).resolve().parent.parent
        for name in ("setup.ps1", "start.ps1"):
            txt = (root / "scripts" / name).read_text(encoding="utf-8")
            self.assertIn('$env:PYTHONUTF8 = "1"', txt)
            self.assertIn("$PyCmd = @(Resolve-Python)", txt)
            self.assertIn("$PyCmd.Count", txt)

    def test_windows_cmd_entry_points(self) -> None:
        root = Path(__file__).resolve().parent.parent
        for name in ("setup.cmd", "start.cmd", "start-demo.cmd"):
            text = (root / "scripts" / name).read_text(encoding="utf-8")
            self.assertIn("chcp 65001", text)
            self.assertIn('set "PYTHONUTF8=1"', text)
            self.assertIn('"%~dp0', text)
            self.assertIn("TRIBODY_NO_PAUSE", text)
            self.assertIn("exit /b %TRIBODY_EXIT%", text)
        self.assertIn('-Demo -Open', (root / "scripts/start-demo.cmd").read_text())
        self.assertIn('if "%~1"==""', (root / "scripts/start.cmd").read_text())

    def test_python_resolver_rejects_empty_stubs(self) -> None:
        import shutil
        shell = shutil.which("pwsh") or shutil.which("powershell")
        if not shell:
            self.skipTest("PowerShell required; exercised on desktop CI")
        root = Path(__file__).resolve().parent.parent
        for name in ("setup.ps1", "start.ps1"):
            text = (root / "scripts" / name).read_text()
            resolver = text[text.index("function Resolve-Python"):text.index("\n\n$PyCmd")]
            # Mock command discovery and executables, but execute the real resolver.
            harness = r"""
$ErrorActionPreference = "Stop"
function Invoke-Good { $global:LASTEXITCODE = 0; "tribody-python-ok" }
function Invoke-Empty { $global:LASTEXITCODE = 0 }
function Invoke-Old { $global:LASTEXITCODE = 0; "too-old" }
function Get-Command {
    param($Name, $ErrorAction)
    if ($script:Available.ContainsKey($Name)) {
        [pscustomobject]@{Source = $script:Available[$Name]}
    }
}
$env:TRIBODY_PYTHON = "preferred"
$script:Available = @{preferred="Invoke-Good"; py="Invoke-Good"}
$result = @(Resolve-Python)
if ($result.Count -ne 1 -or $result[0] -ne "Invoke-Good") { throw "Override not preferred or nested array" }
$script:Available.preferred = "Invoke-Empty"
$result = @(Resolve-Python)
if ($result.Count -ne 2 -or $result[1] -ne "-3") { throw "Empty stub accepted or py prefix lost" }
$script:Available.py = "Invoke-Old"
$script:Available.python = "C:\WindowsApps\python.exe"
$script:Available.python3 = "Invoke-Good"
$result = @(Resolve-Python)
if ($result.Count -ne 1 -or $result[0] -ne "Invoke-Good") { throw "Fallback failed" }
$script:Available.python = "Invoke-Good"
$script:Available.python3 = "Invoke-Empty"
$result = @(Resolve-Python)
if ($result.Count -ne 1 -or $result[0] -ne "Invoke-Good") { throw "python fallback failed" }
$script:Available.python = "Invoke-Empty"
$failed = $false
try { Resolve-Python } catch { $failed = $true }
if (-not $failed) { throw "Empty stubs must fail" }
"""
            proc = subprocess.run([shell, "-NoProfile", "-Command", resolver + "\n" + harness],
                                  capture_output=True, text=True, timeout=30)
            self.assertEqual(proc.returncode, 0, name + proc.stdout + proc.stderr)

    def test_privacy_audit_windows_paths_in_batch_files(self) -> None:
        import importlib.util
        root = Path(__file__).resolve().parent.parent
        spec = importlib.util.spec_from_file_location("privacy_audit", root / "scripts/privacy_audit.py")
        audit = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(audit)
        pattern = dict(audit.FORBIDDEN_PATTERNS)["personal_windows_home_path"]
        prefix = "C:" + chr(92) + "Users" + chr(92)
        for user in ("<user>", "YourName", "runneradmin", "Default", "Public"):
            self.assertIsNone(pattern.search(prefix + user + chr(92)))
        for user in ("Jane Doe", "someone", "Public-person"):
            self.assertIsNotNone(pattern.search(prefix + user + chr(92)))
        self.assertTrue({".cmd", ".bat"} <= audit.TEXT_SUFFIXES)
        with local_temp_dir() as tmp:
            for suffix in (".cmd", ".bat"):
                Path(tmp, "leak" + suffix).write_text(prefix + "someone" + chr(92), encoding="utf-8")
            with patch.object(audit, "ROOT", Path(tmp)), patch("builtins.print"):
                self.assertEqual(audit.main(), 1)

    def test_critical_priority_override_does_not_affect_normal_tasks(self) -> None:
        now = dt.datetime.now(dt.timezone.utc)
        iso = now.isoformat().replace("+00:00", "Z")
        q = {
            "hub": {"remaining_pct": 75.0, "synced_at": iso},
            "executor": {"remaining_pct": 65.0, "synced_at": iso},
            "advisor": {"remaining_pct": 15.0, "synced_at": iso},  # below 30% breaker
        }
        # Normal task: circuit breaker holds, no forced consult
        r_norm = evaluate_routing(q, [], self.config, now=now, priority="normal")
        self.assertFalse(r_norm["must_consult"])
        self.assertFalse(r_norm["override"])
        self.assertIsNone(r_norm["consult_target"])

        # Critical priority: forces Advisor consultation with override=True
        r_crit = evaluate_routing(q, [], self.config, now=now, priority="critical")
        self.assertTrue(r_crit["must_consult"])
        self.assertTrue(r_crit["override"])
        self.assertEqual(r_crit["consult_target"], "advisor")
        self.assertEqual(r_crit["required_gate"], "major_plan_fork")

        # Gate reservation: blocked normally under breaker, allowed with override=True and logged transparently
        self.store.set_quota("advisor", remaining_pct=15.0)
        blocked = reserve_advisor_gate(self.store, "ev-brk-1", "major_plan_fork", "Normal attempt")
        self.assertFalse(blocked["allowed"])
        allowed = reserve_advisor_gate(self.store, "ev-brk-2", "major_plan_fork", "Critical project", override=True)
        self.assertTrue(allowed["allowed"])
        self.assertTrue(allowed["override"])
        self.assertTrue(allowed["record"]["override"])

    def test_executor_dry_run_real_fake_codex_and_missing_binary(self) -> None:
        import os
        import stat
        ws = self.data_dir / "ws"
        ws.mkdir()
        (ws / "test_demo.py").write_text(
            "import unittest\nclass T(unittest.TestCase):\n def test_ok(self): self.assertTrue(True)\n",
            encoding="utf-8",
        )

        # Dry-run by default: does not execute
        dry = dispatch_to_executor(self.store, "codex", "Say hi", workspace=ws, execute=False)
        self.assertTrue(dry["ok"])
        self.assertTrue(dry["dry_run"])

        # Missing binary returns ok=False with actionable hint
        old_path = os.environ.get("PATH", "")
        try:
            os.environ["PATH"] = str(self.data_dir / "empty_bin")
            miss = dispatch_to_executor(self.store, "codex", "Say hi", workspace=ws, execute=True, wait=True)
            self.assertFalse(miss["ok"])
            self.assertEqual(miss["state"], "binary_not_found")

            # Fake codex executable on PATH -> full state chain + SHA-256 verification PASS
            fake_bin = self.data_dir / "fake_bin"
            fake_bin.mkdir()
            fake_codex = fake_bin / ("codex.cmd" if os.name == "nt" else "codex")
            fake_codex.write_text("@echo off\necho fake codex completed\nexit /b 0\n" if os.name == "nt" else "#!/bin/sh\necho 'fake codex completed'\nexit 0\n", encoding="utf-8")
            fake_codex.chmod(fake_codex.stat().st_mode | stat.S_IEXEC)
            os.environ["PATH"] = f"{fake_bin}{os.pathsep}{old_path}"

            res = dispatch_to_executor(
                self.store,
                "codex",
                "Run smoke task",
                workspace=ws,
                execute=True,
                wait=True,
                verify_commands=["python -m unittest discover -s ."],
            )
            self.assertTrue(res["ok"])
            self.assertEqual(res["states"], ["queued", "running", "done_unverified", "verified"])
            self.assertEqual(res["verification"]["verdict"], "PASS")
            self.assertTrue((self.data_dir / res["log_file"]).exists())
            dispatches = self.store.get_dispatches(limit=5)
            self.assertTrue(any(d["kind"] == "dispatch" for d in dispatches))
            self.assertTrue(any(d["kind"] == "receipt" and d["status"] == "verified" for d in dispatches))
        finally:
            os.environ["PATH"] = old_path

    def test_build_argv_windows_quotes_and_python_launchers(self) -> None:
        from tribody.verify import _build_argv
        cases = [
            ('py -3 -m unittest', [sys.executable, '-m', 'unittest']),
            ('python3.12.exe "a b.py"', [sys.executable, 'a b.py']),
            ('"C:\\Program Files\\Python\\python.exe" "C:\\my tests\\test.py"',
             [sys.executable, r'C:\my tests\test.py']),
            ('tool.exe "" "hello world"', ['tool.exe', '', 'hello world']),
        ]
        with patch('tribody.verify.os', SimpleNamespace(name='nt')):
            for command, expected in cases:
                with self.subTest(command=command):
                    self.assertEqual(_build_argv(command), expected)

    def test_py_launcher_receipt_is_allowlisted(self) -> None:
        ws = self.data_dir / 'repo'
        ws.mkdir()
        (ws / 'test_ok.py').write_text('import unittest\nclass T(unittest.TestCase):\n def test_ok(self): pass\n', encoding='utf-8')
        receipt = self.data_dir / 'receipt.json'
        create_receipt(ws, 'T-PY', ['py -3 -m unittest discover'], output_path=receipt)
        self.assertEqual(verify_receipt(receipt)['verdict'], 'PASS')

    def test_powershell_wrapper_and_batch_launchers(self) -> None:
        from tribody.config import save_config
        for suffix in ('.ps1', '.cmd', '.bat'):
            save_config(self.data_dir, {'executors': {'custom': {'command': ['worker' + suffix, '{prompt}']}}})
            for host in ('pwsh', 'powershell') if suffix == '.ps1' else ('unused',):
                def which(name):
                    return None if name == 'pwsh' and host == 'powershell' else name
                with patch('tribody.executor.shutil.which', side_effect=which), patch(
                    'tribody.executor.subprocess.run', return_value=SimpleNamespace(returncode=0, stdout='ok', stderr='')
                ) as run:
                    result = dispatch_to_executor(self.store, 'custom', '中文 prompt with spaces', self.data_dir, execute=True)
                self.assertTrue(result['ok'])
                argv = run.call_args.args[0]
                expected = [host, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] if suffix == '.ps1' else []
                self.assertEqual(argv, expected + ['worker' + suffix, '中文 prompt with spaces'])
                self.assertFalse(run.call_args.kwargs.get('shell', False))

    def test_async_dispatch_closes_parent_log_and_windows_flags(self) -> None:
        for platform in ('nt', 'posix'):
            captured = []
            def spawn(*args, **kwargs):
                self.assertFalse(kwargs['stdout'].closed)
                captured.append(kwargs['stdout'])
                return SimpleNamespace(pid=123)
            with patch('tribody.executor.os', SimpleNamespace(name=platform, environ=os.environ)), patch(
                'tribody.executor.shutil.which', return_value=sys.executable
            ), patch('tribody.executor.subprocess.CREATE_NO_WINDOW', 0x08000000, create=True), patch(
                'tribody.executor.subprocess.Popen', side_effect=spawn
            ) as popen:
                result = dispatch_to_executor(self.store, 'codex', 'async', self.data_dir, execute=True, wait=False)
            self.assertEqual(result['state'], 'running')
            self.assertTrue(captured[0].closed)
            self.assertEqual(popen.call_args.kwargs['creationflags'], 0x08000000 if platform == 'nt' else 0)

    def test_real_async_dispatch(self) -> None:
        from tribody.config import save_config
        save_config(self.data_dir, {'executors': {'python': {
            'command': [sys.executable, '-c', 'print("async completed")']
        }}})
        children = []
        original = subprocess.Popen
        def spawn(*args, **kwargs):
            child = original(*args, **kwargs)
            children.append(child)
            return child
        try:
            with patch('tribody.executor.subprocess.Popen', side_effect=spawn):
                result = dispatch_to_executor(self.store, 'python', 'async smoke', self.data_dir, execute=True, wait=False)
            self.assertEqual(result['state'], 'running')
            self.assertEqual(children[0].wait(timeout=10), 0)
            self.assertIn('async completed', (self.data_dir / result['log_file']).read_text(encoding='utf-8'))
        finally:
            for child in children:
                if child.poll() is None:
                    child.kill()
                child.wait(timeout=10)

    def test_cli_wait_selection(self) -> None:
        from tribody.__main__ import main
        for flags, expected in (([], False), (['--wait'], True), (['--verify-cmd', 'py -3 -m unittest'], True)):
            with patch('tribody.__main__._configure_console_utf8'), patch('builtins.print'), patch(
                'tribody.__main__.dispatch_to_executor', return_value={'ok': True}
            ) as dispatch:
                self.assertEqual(main(['--data-dir', str(self.data_dir), 'dispatch', '--exec', 'codex', '--run', *flags, 'task']), 0)
            self.assertIs(dispatch.call_args.kwargs['wait'], expected)

    def test_console_utf8(self) -> None:
        from tribody.config import _configure_console_utf8
        stdout, stderr = Mock(), Mock()
        with patch('tribody.config.sys.stdout', stdout), patch('tribody.config.sys.stderr', stderr):
            _configure_console_utf8()
        for stream in (stdout, stderr):
            stream.reconfigure.assert_called_once_with(encoding='utf-8', errors='replace')

    def test_inbox_concurrent_poll_and_archive_collisions(self) -> None:
        inbox = InboxCollector(self.store)
        event = inbox.inbox_dir / 'event.json'
        for batch in range(2):
            event.write_text(json.dumps({'type': 'task', 'title': f'batch {batch}'}), encoding='utf-8')
            with patch('tribody.collectors.time.time', return_value=123), ThreadPoolExecutor(max_workers=8) as pool:
                results = list(pool.map(lambda _: inbox.poll(), range(20)))
            self.assertEqual(sum(results), 1)
        self.assertEqual(len(self.store.get_tasks()), 2)
        self.assertEqual(len(list(inbox.processed_dir.glob('*.json'))), 2)

    def test_inbox_archive_retries(self) -> None:
        inbox = InboxCollector(self.store)
        event = inbox.inbox_dir / 'event.json'
        event.write_text('{"type": "task", "title": "retry"}', encoding='utf-8')
        original = Path.replace
        attempts = []
        def replace(source, destination):
            if source == event:
                attempts.append(source)
                if len(attempts) < 3:
                    raise PermissionError('sharing violation')
            return original(source, destination)
        with patch.object(Path, 'replace', replace), patch('tribody.config.time.sleep'):
            self.assertEqual(inbox.poll(), 1)
        self.assertEqual(len(attempts), 3)
        self.assertEqual(inbox.poll(), 0)

    def test_atomic_writes_concurrent_retry_and_cleanup(self) -> None:
        from tribody.config import ensure_initialized, save_config
        from tribody.store import _atomic_write_json
        target = self.data_dir / 'atomic.json'
        original = Path.replace
        barrier = threading.Barrier(20)
        counter_lock = threading.Lock()
        active = peak = 0

        def observed_replace(source, destination):
            nonlocal active, peak
            with counter_lock:
                active += 1
                peak = max(peak, active)
            try:
                # Widen the overlap window so this catches missing writer serialization
                # on non-Windows hosts too, without depending on a sharing violation.
                time.sleep(0.002)
                return original(source, destination)
            finally:
                with counter_lock:
                    active -= 1

        def write(i):
            barrier.wait(timeout=10)
            for _ in range(3):
                save_config(self.data_dir, {'project_name': str(i)})
                ensure_initialized(self.data_dir)
                self.assertIn(load_config(self.data_dir)['project_name'], [str(n) for n in range(20)])
                _atomic_write_json(target, {'value': i})

        with patch.object(Path, 'replace', observed_replace), ThreadPoolExecutor(max_workers=20) as pool:
            list(pool.map(write, range(20)))
        self.assertEqual(peak, 1, 'JSON replacements must not overlap within one process')
        self.assertIn(json.loads(target.read_text())['value'], range(20))
        self.assertIn(load_config(self.data_dir)['project_name'], [str(i) for i in range(20)])
        self.assertEqual(list(self.data_dir.glob('*.tmp')), [])

        # Simulate an external process/antivirus holding the destination beyond
        # the previous five-attempt window. Both public save and store writes retry.
        for write_json in (
            lambda: _atomic_write_json(target, {'value': 'retry'}),
            lambda: save_config(self.data_dir, {'project_name': 'retry'}),
        ):
            attempts = []

            def replace(source, destination):
                attempts.append(source)
                if len(attempts) < 10:
                    raise PermissionError('external sharing violation')
                return original(source, destination)

            with patch.object(Path, 'replace', replace), patch('tribody.config.time.sleep') as sleep, patch(
                'tribody.config.random.uniform', return_value=0.005
            ) as jitter:
                write_json()
            self.assertEqual(len(attempts), 10)
            self.assertEqual(sleep.call_count, 9)
            self.assertEqual(jitter.call_count, 9)
            for attempt, call in enumerate(sleep.call_args_list):
                self.assertAlmostEqual(call.args[0], 0.015 * (1.5 ** attempt) + 0.005)
            self.assertIn(f'.{os.getpid()}.', attempts[0].name)
            self.assertEqual(list(self.data_dir.glob('*.tmp')), [])

        for write_json in (
            lambda: _atomic_write_json(target, {'value': 'fail'}),
            lambda: save_config(self.data_dir, {'project_name': 'fail'}),
        ):
            with patch.object(Path, 'replace', side_effect=PermissionError('locked')) as replace_mock, patch(
                'tribody.config.time.sleep'
            ) as sleep:
                with self.assertRaises(PermissionError):
                    write_json()
            self.assertEqual(replace_mock.call_count, 10)
            self.assertEqual(sleep.call_count, 9)
            self.assertEqual(json.loads(target.read_text())['value'], 'retry')
            self.assertEqual(load_config(self.data_dir)['project_name'], 'retry')
            self.assertEqual(list(self.data_dir.glob('*.tmp')), [])

    def test_lan_excludes_link_local_from_both_sources(self) -> None:
        from tribody.server import discover_lan_ips
        with patch('tribody.server.socket.socket') as socket_mock, patch(
            'tribody.server.socket.getaddrinfo', return_value=[
                (None, None, None, None, (ip, 0)) for ip in ('169.254.2.3', '127.0.0.1', '192.168.1.2', '192.168.1.2')
            ]
        ):
            socket_mock.return_value.__enter__.return_value.getsockname.return_value = ('169.254.1.2', 0)
            self.assertEqual(discover_lan_ips(), ['192.168.1.2'])

    def test_lan_hostname_timeout_returns_udp_snapshot(self) -> None:
        from tribody.server import discover_lan_ips
        release = threading.Event()
        started = threading.Event()
        workers = []

        def slow_getaddrinfo(*args):
            workers.append(threading.current_thread())
            started.set()
            release.wait(timeout=2)
            return [(None, None, None, None, ('192.168.1.3', 0))]

        with patch('tribody.server.socket.socket') as socket_mock, patch(
            'tribody.server.socket.gethostname', return_value='offline.local'
        ), patch('tribody.server.socket.getaddrinfo', side_effect=slow_getaddrinfo):
            socket_mock.return_value.__enter__.return_value.getsockname.return_value = ('192.168.1.2', 0)
            try:
                before = time.monotonic()
                ips = discover_lan_ips()
                elapsed = time.monotonic() - before
                self.assertTrue(started.is_set())
                self.assertGreaterEqual(elapsed, 0.5)
                self.assertLess(elapsed, 1.0)
                self.assertEqual(ips, ['192.168.1.2'])
                self.assertTrue(workers[0].daemon)
            finally:
                release.set()
                for worker in workers:
                    worker.join(timeout=1)
            self.assertEqual(ips, ['192.168.1.2'])

    def test_static_path_cannot_escape_to_sibling_with_shared_prefix(self) -> None:
        app = TriBodyApp(self.data_dir)
        app.web_dir = self.data_dir / 'web'
        app.web_dir.mkdir()
        sibling = self.data_dir / 'web-private'
        sibling.mkdir()
        (sibling / 'secret.txt').write_text('private', encoding='utf-8')
        (app.web_dir / 'public.txt').write_text('public', encoding='utf-8')
        handler = object.__new__(make_handler(app))
        handler._send_file = Mock()
        handler._send_json = Mock()
        handler.path = '/../web-private/secret.txt'
        handler.do_GET()
        handler._send_file.assert_not_called()
        self.assertEqual(handler._send_json.call_args.args[1], 404)
        handler.path = '/public.txt'
        handler.do_GET()
        handler._send_file.assert_called_once_with((app.web_dir / 'public.txt').resolve())

    def test_metadata_collector_opt_in_and_zero_home_path_leak(self) -> None:
        sample_dir = self.data_dir / "fake_sessions"
        sample_dir.mkdir()
        (sample_dir / "rollout-a.jsonl").write_text('{"secret_text": "NEVER_READ_THIS"}\n', encoding="utf-8")
        (sample_dir / "rollout-b.jsonl").write_text('{"secret_text": "NEVER_READ_THIS"}\n', encoding="utf-8")

        # Disabled by default -> zero reads, zero satellites
        off = collect_local_sessions_metadata(self.store, sessions_dir=sample_dir)
        self.assertFalse(off["enabled"])
        self.assertFalse(off["scanned"])
        self.assertEqual(off["active_count"], 0)

        # Explicitly enabled -> counts metadata only, leaks zero filesystem paths or file contents
        on = collect_local_sessions_metadata(self.store, enabled_override=True, sessions_dir=sample_dir)
        self.assertTrue(on["enabled"])
        self.assertEqual(on["active_count"], 2)
        dumped = json.dumps(on, ensure_ascii=False)
        self.assertNotIn(str(Path.home()), dumped)
        self.assertNotIn("NEVER_READ_THIS", dumped)
        self.assertNotIn("rollout-a", dumped)

    def test_metadata_collector_timestamp_tolerance(self) -> None:
        sample_dir = self.data_dir / "timestamp_sessions"
        sample_dir.mkdir()
        session_file = sample_dir / "rollout.jsonl"
        session_file.write_text("{}\n", encoding="utf-8")
        mtime = session_file.stat().st_mtime
        active_window = self.config["collectors"]["codex_sessions"]["active_window_seconds"]
        for age, expected in ((-0.5, 1), (-5.0, 1), (-5.5, 0), (-60.0, 0),
                              (active_window, 1), (active_window + 1, 0)):
            with self.subTest(age=age):
                result = collect_local_sessions_metadata(
                    self.store, enabled_override=True, sessions_dir=sample_dir,
                    now_ts=mtime + age,
                )
                self.assertEqual(result["active_count"], expected)
                self.assertEqual(len(result["satellites"]), expected)

    def test_read_only_lan_blocks_non_loopback_post(self) -> None:
        app = TriBodyApp(self.data_dir, demo_mode=False, listen_host="0.0.0.0", listen_port=8765, read_only_lan=True)
        handler_cls = make_handler(app)
        # Simulate non-loopback client check directly
        dummy = object.__new__(handler_cls)
        dummy.client_address = ("192.168.1.50", 54321)
        self.assertFalse(dummy._is_loopback())
        dummy.client_address = ("127.0.0.1", 54321)
        self.assertTrue(dummy._is_loopback())

    def test_http_server_endpoints_and_pwa_assets(self) -> None:
        app = TriBodyApp(self.data_dir, demo_mode=False, listen_host="0.0.0.0", listen_port=8765, read_only_lan=True)
        server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(app))
        port = server.server_address[1]
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        base = f"http://127.0.0.1:{port}"
        try:
            with urllib.request.urlopen(f"{base}/api/health", timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                body = json.loads(resp.read().decode())
                self.assertTrue(body["ok"])
                self.assertFalse(body["read_only_client"])

            with urllib.request.urlopen(f"{base}/api/remote-info", timeout=5) as resp:
                info = json.loads(resp.read().decode())
                self.assertTrue(info["lan_enabled"])
                self.assertTrue(info["read_only_lan"])

            with urllib.request.urlopen(f"{base}/manifest.webmanifest", timeout=5) as resp:
                manifest = json.loads(resp.read().decode())
                self.assertEqual(manifest["display"], "standalone")

            with urllib.request.urlopen(f"{base}/icon-512.png", timeout=5) as resp:
                self.assertGreater(len(resp.read()), 10_000)

            req = urllib.request.Request(
                f"{base}/api/decisions",
                data=json.dumps({"question": "Pick theme?", "options": ["Dark", "Light"], "recommended": "Dark"}).encode(),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                dec = json.loads(resp.read().decode())["decision"]
                self.assertEqual(dec["status"], "pending")

            req2 = urllib.request.Request(
                f"{base}/api/decisions/resolve",
                data=json.dumps({"decision_id": dec["decision_id"], "chosen": "Dark"}).encode(),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req2, timeout=5) as resp:
                resolved = json.loads(resp.read().decode())["decision"]
                self.assertEqual(resolved["status"], "resolved")
                self.assertEqual(resolved["chosen"], "Dark")
        finally:
            server.shutdown()
            server.server_close()

    def test_orbit_renderer_power_and_gpu_guardrails(self) -> None:
        import re

        root = Path(__file__).resolve().parent.parent
        orbit_js = (root / "web" / "orbit.js").read_text(encoding="utf-8")
        orbit_code = re.sub(r"/\*[\s\S]*?\*/|//[^\n]*", "", orbit_js)
        styles_css = (root / "web" / "styles.css").read_text(encoding="utf-8")
        cockpit_js = (root / "web" / "cockpit.js").read_text(encoding="utf-8")
        # The standalone /orbit page was removed; the cockpit hosts the orbit
        # view inline, so the page-level assertions now read index.html.
        orbit_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        widget_js = (root / "web" / "widget.js").read_text(encoding="utf-8")

        # Never regress to per-segment evenodd stencil clipping or per-frame layout reads
        self.assertNotIn("clip('evenodd')", orbit_code)
        self.assertNotIn('clip("evenodd")', orbit_code)
        self.assertIn("IntersectionObserver", orbit_code)
        self.assertIn("targetFrameMs", orbit_code)
        self.assertIn("measureNodeSizes", orbit_code)

        # Avoid live backdrop-filter blur on moving planet labels over the animated canvas
        node_btn_start = styles_css.index(".orbit-nodes button {")
        node_btn_block = styles_css[node_btn_start:styles_css.index("}", node_btn_start)]
        self.assertNotIn("backdrop-filter", node_btn_block)

        # Pause background polling while tab is hidden. The standalone orbit page is
        # gone, so the cockpit script is the one that owns the visibility hook.
        for src in (cockpit_js, orbit_js, widget_js):
            self.assertIn("visibilitychange", src)
            self.assertIn("document.hidden", src)

    def test_codex_direct_dispatch_is_task_scoped_and_restores_after_done(self) -> None:
        save_config(self.data_dir, {
            "roles": {
                "hub": {"provider": "Neon"},
                "executor": {"provider": "DSH"},
                "advisor": {"provider": "Astra + Opus"},
            },
            "executors": {
                "dsh": {
                    "command": [sys.executable, "-c", "print('direct dsh completed')"],
                    "timeout_seconds": 30,
                    "max_log_bytes": 4096,
                }
            },
        })
        self.store.set_quota("hub", remaining_pct=88.0)
        self.store.set_quota("executor", remaining_pct=66.0)
        self.store.set_quota("advisor", remaining_pct=77.0)
        config_before = (self.data_dir / "config.json").read_bytes()

        normal = self.store.create_task("ordinary task", owner="executor", project="normal")
        normal_before = next(t for t in self.store.get_tasks() if t["task_id"] == normal["task_id"])
        self.store.record_dispatch("hub", "executor", "historical handoff without initiator")
        historical = self.store.get_dispatches(limit=1)[0]
        self.assertNotIn("initiator", historical)

        result = dispatch_to_executor(
            self.store,
            "dsh",
            "Codex direct task",
            workspace=self.data_dir,
            execute=True,
            wait=True,
            initiator="codex",
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["state"], "done_unverified")
        self.assertEqual(result["initiator"], "codex")

        tasks = self.store.get_tasks()
        direct = next(t for t in tasks if t["task_id"] == result["task_id"])
        normal_after = next(t for t in tasks if t["task_id"] == normal["task_id"])
        self.assertEqual(direct["initiator"], "codex")
        self.assertEqual(direct["executor"], "dsh")
        self.assertEqual(direct["status"], "review")
        self.assertEqual(direct["supervisor_review"]["status"], "pending")
        self.assertFalse(direct["supervisor_review"].get("evidence"))
        self.assertEqual(normal_before, normal_after)

        dispatches = self.store.get_dispatches(limit=8)
        direct_events = [d for d in dispatches if d.get("task_id") == result["task_id"]]
        self.assertTrue(direct_events)
        self.assertTrue(all(d.get("initiator") == "codex" for d in direct_events))
        self.assertTrue(any(d["kind"] == "receipt" and d.get("initiator") == "codex" for d in direct_events))

        snap = {
            "is_demo": False,
            "config": self.store.get_config(),
            "quotas": self.store.get_quotas(),
            "tasks": tasks,
            "sessions": self.store.get_sessions(),
            "dispatches": dispatches,
            "routing": {},
        }
        orbit = project_orbit(snap)
        scope = orbit["task_scope"]
        self.assertTrue(scope["active"])
        self.assertEqual(scope["task_id"], result["task_id"])
        self.assertEqual(scope["label_zh"], "仅本次任务")
        self.assertFalse(scope["supervisor_review"]["reviewed"])
        by_id = {n["id"]: n for n in orbit["nodes"]}

        # The hub keeps its own remaining balance for every dispatcher; only the
        # model label changes (Astra for a Codex direct task).
        self.assertEqual(by_id["hub"]["provider"], "Astra")
        self.assertTrue(by_id["hub"]["task_scoped"])
        self.assertEqual(by_id["hub"]["remaining_pct"], 88.0)
        self.assertTrue(by_id["hub"]["quota_applicable"])
        # The executor keeps its measured key-pool balance during a dispatch;
        # it is the same route the DSH run uses.
        self.assertEqual(by_id["executor"]["remaining_pct"], 66.0)
        self.assertTrue(by_id["executor"]["quota_applicable"])
        self.assertEqual(by_id["executor"]["provider"], "DeepSeek")
        self.assertEqual(by_id["advisor"]["name"], "Supervisors")
        self.assertEqual(by_id["advisor"]["provider"], "Carbon + Opus")
        self.assertEqual(by_id["advisor"]["remaining_pct"], 77.0)
        self.assertEqual(by_id["advisor"]["quota_owner"], "Opus")
        self.assertEqual(by_id["advisor"]["review_status"], "pending")
        self.assertFalse(by_id["advisor"]["reviewed"])
        self.assertTrue(any(s.get("task_id") == result["task_id"] for s in by_id["executor"]["satellites"]))

        # Ending the task restores the configured view and the real Neon quota.
        self.store.update_task(result["task_id"], status="done")
        orbit_after = project_orbit({**snap, "tasks": self.store.get_tasks()})
        self.assertFalse(orbit_after["task_scope"]["active"])
        hub_after = next(n for n in orbit_after["nodes"] if n["id"] == "hub")
        self.assertEqual(hub_after["provider"], "Neon")
        self.assertEqual(hub_after["remaining_pct"], 88.0)
        self.assertEqual((self.data_dir / "config.json").read_bytes(), config_before)

    def test_codex_direct_failure_restores_scope_and_review_stays_pending(self) -> None:
        save_config(self.data_dir, {
            "roles": {
                "hub": {"provider": "Neon"},
                "executor": {"provider": "DSH"},
                "advisor": {"provider": "Astra + Opus"},
            },
            "executors": {
                "dsh": {
                    "command": [sys.executable, "-c", "raise SystemExit(1)"],
                    "timeout_seconds": 30,
                    "max_log_bytes": 4096,
                }
            },
        })
        self.store.set_quota("hub", remaining_pct=55.0)
        result = dispatch_to_executor(
            self.store,
            "dsh",
            "Codex direct failure",
            workspace=self.data_dir,
            execute=True,
            wait=True,
            initiator="codex",
        )
        self.assertFalse(result["ok"])
        task = next(t for t in self.store.get_tasks() if t["task_id"] == result["task_id"])
        self.assertEqual(task["status"], "blocked")
        self.assertEqual(task["supervisor_review"]["status"], "pending")
        orbit = project_orbit({
            "is_demo": False,
            "config": self.store.get_config(),
            "quotas": self.store.get_quotas(),
            "tasks": self.store.get_tasks(),
            "sessions": self.store.get_sessions(),
            "dispatches": self.store.get_dispatches(limit=8),
            "routing": {},
        })
        self.assertFalse(orbit["task_scope"]["active"])
        hub = next(n for n in orbit["nodes"] if n["id"] == "hub")
        self.assertEqual(hub["provider"], "Neon")
        self.assertEqual(hub["remaining_pct"], 55.0)

        # A passing executor receipt is self-verification, never supervisor approval.
        review_task = self.store.create_task(
            "receipt only", owner="executor", status="review", initiator="codex", executor="dsh"
        )
        self.store.update_task(review_task["task_id"], receipt_verified=True)
        refreshed = next(t for t in self.store.get_tasks() if t["task_id"] == review_task["task_id"])
        self.assertTrue(refreshed["receipt_verified"])
        review = supervisor_review(refreshed)
        self.assertEqual(review["status"], "pending")
        self.assertFalse(review["reviewed"])

    def test_task_scope_selection_does_not_mutate_other_tasks(self) -> None:
        tasks = [
            {
                "task_id": "T-OLD",
                "title": "old direct",
                "initiator": "codex",
                "executor": "dsh",
                "status": "in_progress",
                "updated_at": "2026-01-01T00:00:00Z",
                "supervisor_review": {"status": "pending", "reviewers": ["Opus", "Carbon"]},
            },
            {
                "task_id": "T-NEW",
                "title": "new direct review",
                "initiator": "codex",
                "executor": "dsh",
                "status": "review",
                "updated_at": "2026-01-02T00:00:00Z",
                "supervisor_review": {"status": "pending", "reviewers": ["Opus", "Carbon"]},
            },
            {
                "task_id": "T-NORMAL",
                "title": "normal",
                "owner": "executor",
                "status": "review",
                "updated_at": "2026-01-03T00:00:00Z",
            },
        ]
        before = json.loads(json.dumps(tasks))
        scope = derive_task_scope(tasks)
        self.assertTrue(scope["active"])
        # Executing tasks win over an older review task by default.
        self.assertEqual(scope["task_id"], "T-OLD")
        self.assertEqual(tasks, before)

    def test_dual_hub_sources_switch_and_progress_bands(self) -> None:
        codex = {
            "task_id": "T-CODEX",
            "title": "Codex direct build",
            "initiator": "codex",
            "executor": "dsh",
            "status": "in_progress",
            "stage": "execute",
            "progress": 55,
            "rework_count": 0,
            "updated_at": "2026-02-01T10:00:00Z",
            "created_at": "2026-02-01T09:00:00Z",
            "events": [
                {"at": "2026-02-01T09:00:00Z", "kind": "created", "detail": "Created on track2 (executor)"},
                {"at": "2026-02-01T09:01:00Z", "kind": "dispatch", "text": "调度开始 · codex → DeepSeek"},
                {"at": "2026-02-01T09:30:00Z", "kind": "report", "text": "阶段结论 · 核心接口已完成"},
            ],
            "supervisor_review": {"status": "pending", "reviewers": ["Carbon", "Opus"], "evidence": None},
        }
        antigravity = {
            "task_id": "T-NEON",
            "title": "Neon dispatched build",
            "initiator": "antigravity",
            "executor": "dsh",
            "status": "in_progress",
            "stage": "execute",
            "progress": 75,
            "rework_count": 0,
            "updated_at": "2026-02-01T11:00:00Z",
            "created_at": "2026-02-01T10:30:00Z",
            "events": [
                {"at": "2026-02-01T10:30:00Z", "kind": "created", "detail": "Created on track2 (executor)"},
                {"at": "2026-02-01T10:31:00Z", "kind": "dispatch", "text": "调度开始 · antigravity → DeepSeek"},
            ],
            "supervisor_review": {"status": "pending", "reviewers": ["Astra", "Opus"], "evidence": None},
        }
        tasks = [codex, antigravity]
        before = json.loads(json.dumps(tasks))

        # Default: most recent executing task (Neon source).
        scope = derive_task_scope(tasks)
        self.assertEqual(scope["task_id"], "T-NEON")
        self.assertEqual(scope["initiator"], "antigravity")
        self.assertEqual(scope["hub_model"], "Neon")
        self.assertEqual(scope["roles"]["hub"]["provider"], "Neon")
        self.assertEqual(scope["roles"]["executor"]["provider"], "DeepSeek")
        self.assertEqual(scope["roles"]["advisor"]["provider"], "Astra + Opus")
        self.assertEqual(scope["supervisor_review"]["reviewers"], ["Astra", "Opus"])
        self.assertEqual(scope["progress"]["phase"], "selftest")
        self.assertEqual(scope["progress"]["pct"], 75)
        self.assertEqual(len(scope["active_tasks"]), 2)

        # Explicit switch: Codex source keeps its own Hub and supervisors.
        codex_scope = derive_task_scope(tasks, selected_task_id="T-CODEX")
        self.assertEqual(codex_scope["task_id"], "T-CODEX")
        self.assertEqual(codex_scope["hub_model"], "Astra")
        self.assertEqual(codex_scope["roles"]["hub"]["provider"], "Astra")
        self.assertEqual(codex_scope["roles"]["advisor"]["provider"], "Carbon + Opus")
        self.assertEqual(codex_scope["supervisor_review"]["reviewers"], ["Carbon", "Opus"])
        self.assertEqual(codex_scope["progress"]["phase"], "develop")
        self.assertEqual(codex_scope["progress"]["pct"], 55)
        self.assertEqual(len(codex_scope["progress"]["last_3"]), 3)
        self.assertEqual(tasks, before)

        # Completed selection falls back to another active task.
        tasks[1]["status"] = "done"
        fallback = derive_task_scope(tasks, selected_task_id="T-NEON")
        self.assertEqual(fallback["task_id"], "T-CODEX")
        self.assertEqual(fallback["initiator"], "codex")

        # Stage bands are estimates from real state, never wall-clock inflation.
        self.assertEqual(task_progress({"status": "in_progress", "stage": "intake"})["pct"], 5)
        self.assertEqual(task_progress({"status": "in_progress", "stage": "plan"})["pct"], 15)
        self.assertEqual(task_progress({"status": "in_progress", "stage": "execute", "progress": 40})["pct"], 40)
        self.assertEqual(task_progress({"status": "in_progress", "stage": "execute", "progress": 78})["phase"], "selftest")
        review = task_progress({"status": "review", "stage": "review", "progress": 99})
        self.assertGreaterEqual(review["pct"], 85)
        self.assertLessEqual(review["pct"], 99)
        self.assertEqual(task_progress({"status": "done", "stage": "done", "progress": 99})["pct"], 100)
        rework = task_progress({"status": "in_progress", "stage": "execute", "progress": 50, "rework_count": 1})
        self.assertEqual(rework["phase"], "rework")
        self.assertTrue(rework["is_rework"])

        # Evidence-backed review is explicit; assignment alone is not reviewed.
        reviewed = dict(codex)
        reviewed["supervisor_review"] = {"status": "reviewed", "reviewers": ["Carbon", "Opus"], "evidence": "API 与测试通过"}
        self.assertTrue(supervisor_review(reviewed)["reviewed"])
        self.assertFalse(supervisor_review(codex)["reviewed"])

    def test_neon_alias_persists_as_antigravity_and_review_needs_evidence(self) -> None:
        self.assertEqual(normalize_initiator("neon"), "antigravity")
        task = self.store.create_task(
            "Neon dispatched task",
            owner="executor",
            initiator="neon",
            executor="dsh",
        )
        self.assertEqual(task["initiator"], "antigravity")
        self.assertEqual(task["supervisor_review"]["reviewers"], ["Astra", "Opus"])

        event = self.store.record_dispatch(
            "hub", "executor", "Neon dispatch", task_id=task["task_id"], initiator="neon"
        )
        self.assertEqual(event["initiator"], "antigravity")
        self.assertEqual(self.store.get_dispatches(limit=1)[0]["initiator"], "antigravity")

        with self.assertRaises(ValueError):
            self.store.record_supervisor_review(task["task_id"], evidence="   ")
        revised = self.store.record_supervisor_review(task["task_id"], evidence="公开结论：验收通过")
        self.assertEqual(revised["supervisor_review"]["status"], "reviewed")
        self.assertEqual(revised["supervisor_review"]["evidence"], "公开结论：验收通过")
        self.assertEqual(revised["supervisor_review"]["reviewers"], ["Astra", "Opus"])

        reported = self.store.update_task(
            task["task_id"], stage="review", progress=89, report="自测通过，等待验收"
        )
        self.assertEqual(reported["public_stage_note"], "自测通过，等待验收")
        self.assertTrue(any("自测通过" in ev.get("text", "") for ev in reported["events"]))

    def test_antigravity_dispatch_runs_with_real_origin(self) -> None:
        save_config(self.data_dir, {
            "executors": {
                "dsh": {
                    "command": [sys.executable, "-c", "print('neon dsh completed')"],
                    "timeout_seconds": 30,
                    "max_log_bytes": 4096,
                }
            },
        })
        result = dispatch_to_executor(
            self.store,
            "dsh",
            "Neon direct task",
            workspace=self.data_dir,
            execute=True,
            wait=True,
            initiator="neon",
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["initiator"], "antigravity")
        task = next(t for t in self.store.get_tasks() if t["task_id"] == result["task_id"])
        self.assertEqual(task["initiator"], "antigravity")
        self.assertEqual(task["executor"], "dsh")
        self.assertTrue(any(ev.get("kind") == "dispatch" for ev in task["events"]))
        events = [d for d in self.store.get_dispatches(limit=8) if d.get("task_id") == result["task_id"]]
        self.assertTrue(events)
        self.assertTrue(all(d.get("initiator") == "antigravity" for d in events))

    def test_cli_initiator_passthrough_and_default(self) -> None:
        from tribody.__main__ import main
        with patch('tribody.__main__._configure_console_utf8'), patch('builtins.print'), patch(
            'tribody.__main__.dispatch_to_executor', return_value={'ok': True}
        ) as dispatch:
            self.assertEqual(main([
                '--data-dir', str(self.data_dir), 'dispatch', '--exec', 'dsh', '--run',
                '--initiator', 'codex', 'direct task',
            ]), 0)
        self.assertEqual(dispatch.call_args.kwargs['initiator'], 'codex')

        with patch('tribody.__main__._configure_console_utf8'), patch('builtins.print'), patch(
            'tribody.__main__.dispatch_to_executor', return_value={'ok': True}
        ) as dispatch:
            self.assertEqual(main([
                '--data-dir', str(self.data_dir), 'dispatch', '--exec', 'dsh', '--run',
                '--initiator', 'neon', 'neon direct task',
            ]), 0)
        self.assertEqual(dispatch.call_args.kwargs['initiator'], 'neon')

        with patch('tribody.__main__._configure_console_utf8'), patch('builtins.print'), patch(
            'tribody.__main__.dispatch_to_executor', return_value={'ok': True}
        ) as dispatch:
            self.assertEqual(main([
                '--data-dir', str(self.data_dir), 'dispatch', '--exec', 'dsh', '--run', 'normal task',
            ]), 0)
        self.assertIsNone(dispatch.call_args.kwargs['initiator'])

    def test_server_snapshot_exposes_task_scope_without_writing_config(self) -> None:
        app = TriBodyApp(self.data_dir)
        config_path = self.data_dir / "config.json"
        before = config_path.read_bytes()
        task = app.store.create_task(
            "server scope", owner="executor", status="in_progress", initiator="codex", executor="dsh"
        )
        neon_task = app.store.create_task(
            "server neon scope", owner="executor", status="in_progress", initiator="antigravity", executor="dsh"
        )
        snap = app.snapshot(force_demo=False)
        self.assertTrue(snap["task_scope"]["active"])
        self.assertTrue(snap["orbit"]["task_scope"]["active"])
        codex_snap = app.snapshot(force_demo=False, task_id=task["task_id"])
        self.assertEqual(codex_snap["task_scope"]["task_id"], task["task_id"])
        self.assertEqual(codex_snap["task_scope"]["hub_model"], "Astra")
        neon_snap = app.snapshot(force_demo=False, task_id=neon_task["task_id"])
        self.assertEqual(neon_snap["task_scope"]["task_id"], neon_task["task_id"])
        self.assertEqual(neon_snap["task_scope"]["hub_model"], "Neon")
        self.assertEqual(config_path.read_bytes(), before)

    def test_task_scope_frontend_wiring(self) -> None:
        root = Path(__file__).resolve().parent.parent
        cockpit_js = (root / "web" / "cockpit.js").read_text(encoding="utf-8")
        orbit_js = (root / "web" / "orbit.js").read_text(encoding="utf-8")
        # The standalone /orbit page was removed; the cockpit hosts the orbit
        # view inline, so the page-level assertions now read index.html.
        orbit_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        index_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        self.assertIn("taskScopeBanner", index_html)
        self.assertIn("renderTaskScope", cockpit_js)
        self.assertIn("task_scope", cockpit_js)
        self.assertIn("task_scope", orbit_js)
        self.assertIn("orbit-scope-badge", orbit_js)
        self.assertIn("Carbon + Opus", cockpit_js + orbit_js + orbit_html)
        self.assertIn("Astra + Opus", cockpit_js + orbit_js + orbit_html)
        self.assertIn("待评审", cockpit_js + orbit_js + orbit_html)
        self.assertIn("仅本次任务", cockpit_js + orbit_js + orbit_html)
        # Dual-source progress capsule/popover and per-task switching are real UI.
        for token in ("node-capsule", "node-progress", "orbit-task-popover", "data-task-capsule", "orbit-task-tabs"):
            self.assertIn(token, orbit_js)
        for token in ("taskQuery", "setTaskChoice", "tribody-task-choice"):
            self.assertIn(token, orbit_js)
        usage_js = (root / "web" / "model-usage.js").read_text(encoding="utf-8")
        self.assertIn("antigravity", usage_js)
        self.assertIn("Astra + Opus", usage_js)
        self.assertIn("carbon", usage_js)
        # No manual role selector was introduced for the task-level view.
        self.assertNotIn("data-role-override", cockpit_js + orbit_js)


if __name__ == "__main__":
    unittest.main()
