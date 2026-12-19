#!/usr/bin/env python3
"""SL-BATBADBUT-1: a roster email must never reach cmd.exe carrying shell-special text."""
import subprocess

import pytest

import firm_admin_report as far

BAD = [
    'x"& type nul > fired &"y@example.com',
    "x& type nul > fired &y@example.com",
    "a%USERPROFILE%b@example.com",
    "a|b@example.com",
    "a^b@example.com",
]


@pytest.mark.parametrize("payload", BAD)
def test_refused_before_any_subprocess(monkeypatch, payload):
    calls = []
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: calls.append(a))
    with pytest.raises(SystemExit) as exc:
        far.query_subscription_status(["ok@example.com", payload])
    assert "data row 2" in str(exc.value)
    assert calls == []


def test_ordinary_addresses_still_queried(monkeypatch):
    seen = []

    def fake_run(cmd, **kwargs):
        seen.append(cmd[-1])
        return subprocess.CompletedProcess(cmd, 0, '[{"results": []}]', "")

    monkeypatch.setattr(far.shutil, "which", lambda name: name)
    monkeypatch.setattr(subprocess, "run", fake_run)
    assert far.query_subscription_status(["O'Brien+cpa@example.com"]) == {}
    assert "'o''brien+cpa@example.com'" in seen[0]
