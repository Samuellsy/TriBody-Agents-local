"""Browser acceptance script checks that do not need Edge/CDP.

The full script stays a real Edge acceptance when a browser can launch.  These
tests cover syntax, size parsing, the synthetic fixture shape, and the two
browser flags that made the old run hang or hide scrollbars.
"""

from __future__ import annotations

import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "tests" / "browser_acceptance.cjs"
UNIT = ROOT / "tests" / "browser_acceptance_unit.cjs"


class BrowserAcceptanceUnitTests(unittest.TestCase):
    def test_node_syntax_and_pure_helpers(self) -> None:
        node = shutil.which("node")
        if not node:
            self.skipTest("node is not installed")
        syntax = subprocess.run(
            [node, "--check", str(SCRIPT)],
            cwd=str(ROOT), capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(syntax.returncode, 0, syntax.stderr)
        unit = subprocess.run(
            [node, str(UNIT)],
            cwd=str(ROOT), capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(unit.returncode, 0, unit.stderr)
        self.assertIn("browser_acceptance_unit ok", unit.stdout)

    def test_browser_flags_do_not_hide_scrollbars_or_widen_origins(self) -> None:
        text = SCRIPT.read_text(encoding="utf-8")
        self.assertNotIn("--hide-scrollbars", text)
        self.assertNotIn("--remote-allow-origins=*", text)
        self.assertIn("terminateChild", text)
        self.assertIn("cdp.close()", text)
        self.assertIn("childExit", text)


if __name__ == "__main__":
    unittest.main()