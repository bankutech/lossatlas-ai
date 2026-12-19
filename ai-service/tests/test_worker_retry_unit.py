from __future__ import annotations

import importlib
from typing import Any

from app import config, db


class _FakeCursor:
    def __init__(self, *, rowcount: int = 1, fetchone_seq: list[Any] | None = None, fetchall_seq: list[list[Any]] | None = None) -> None:
        self.rowcount = rowcount
        self._fetchone_seq = list(fetchone_seq or [])
        self._fetchall_seq = list(fetchall_seq or [])
        self.executed: list[tuple[str, Any]] = []
        self.description: list[tuple[str]] | None = None

    def execute(self, sql: str, params: Any = None) -> None:
        self.executed.append((sql, params))

    def fetchone(self) -> Any:
        if self._fetchone_seq:
            return self._fetchone_seq.pop(0)
        return None

    def fetchall(self) -> list[Any]:
        if self._fetchall_seq:
            return self._fetchall_seq.pop(0)
        return []

    def close(self) -> None:
        return None


class _FakeConn:
    def __init__(self, cursor: _FakeCursor) -> None:
        self._cursor = cursor
        self.commits = 0
        self.rollbacks = 0

    def cursor(self) -> _FakeCursor:
        return self._cursor

    def commit(self) -> None:
        self.commits += 1

    def rollback(self) -> None:
        self.rollbacks += 1


def test_default_worker_id_is_unique_per_instance(monkeypatch):
    monkeypatch.delenv("WORKER_ID", raising=False)
    monkeypatch.setenv("DATABASE_URL", "postgresql://user:pass@127.0.0.1:5432/db")
    importlib.reload(config)

    id1 = config._default_worker_id()
    id2 = config._default_worker_id()
    assert id1.startswith("worker-")
    assert id2.startswith("worker-")
    assert id1 != id2

    s1 = config.settings
    importlib.reload(config)
    s2 = config.settings
    assert s1.worker_id != s2.worker_id

    monkeypatch.setenv("WORKER_ID", "pinned-worker-01")
    importlib.reload(config)
    assert config.settings.worker_id == "pinned-worker-01"

    monkeypatch.delenv("WORKER_ID", raising=False)
    importlib.reload(config)


def test_heartbeat_job_fences_by_worker_and_attempt():
    cur_ok = _FakeCursor(rowcount=1)
    conn_ok = _FakeConn(cur_ok)
    assert db.heartbeat_job(conn_ok, "job-1", "worker-a", 120, attempt_count=2) is True
    assert conn_ok.commits == 1
    sql, params = cur_ok.executed[0]
    assert "worker_id = %s" in sql
    assert "attempt_count = %s" in sql
    assert params == ("120", "job-1", "worker-a", 2)

    cur_lost = _FakeCursor(rowcount=0)
    conn_lost = _FakeConn(cur_lost)
    assert db.heartbeat_job(conn_lost, "job-1", "worker-a", 120, attempt_count=2) is False
    assert conn_lost.commits == 1


def test_fail_job_fences_stale_worker_and_skips_audit():
    cur_lost = _FakeCursor(rowcount=0)
    conn_lost = _FakeConn(cur_lost)
    job = db.ClaimedJob("job-1", "dv-1", "doc-1", 1, "Title", "pdfs/aa/a.pdf", 3, 3, "trace1", worker_id="worker-stale")

    updated = db.fail_job(conn_lost, job, "PIPELINE_ERROR", "boom", permanent=False)
    assert updated is False
    assert conn_lost.commits == 1
    assert len(cur_lost.executed) == 1
    sql, params = cur_lost.executed[0]
    assert "AND worker_id = %s" in sql
    assert "AND attempt_count = %s" in sql
    assert params[-2:] == ("worker-stale", 3)


def test_fail_job_retryable_vs_permanent_transitions():
    cur_retry = _FakeCursor(rowcount=1)
    conn_retry = _FakeConn(cur_retry)
    job_retry = db.ClaimedJob("job-2", "dv-2", "doc-2", 1, "Title", "pdfs/aa/b.pdf", 1, 3, "trace2", worker_id="worker-1")
    assert db.fail_job(conn_retry, job_retry, "TRANSIENT_ERR", "temp failure", permanent=False) is True
    assert len(cur_retry.executed) == 1
    sql_r, params_r = cur_retry.executed[0]
    assert "SET status = %s" in sql_r
    assert params_r[0] == "FAILED_RETRYABLE"
    assert params_r[3] == "FAILED_RETRYABLE"
    assert str(params_r[4]) == "20"

    cur_perm = _FakeCursor(rowcount=1)
    conn_perm = _FakeConn(cur_perm)
    job_perm = db.ClaimedJob("job-3", "dv-3", "doc-3", 1, "Title", "pdfs/aa/c.pdf", 3, 3, "trace3", worker_id="worker-1")
    assert db.fail_job(conn_perm, job_perm, "MAX_ATTEMPTS", "exhausted", permanent=False) is True
    assert len(cur_perm.executed) == 2
    sql_p, params_p = cur_perm.executed[0]
    assert "SET status = %s" in sql_p
    assert "CASE WHEN %s = 'FAILED_PERMANENT' THEN now()" in sql_p
    assert params_p[0] == "FAILED_PERMANENT"
    assert params_p[3] == "FAILED_PERMANENT"
    assert "INSERT INTO audit_log" in cur_perm.executed[1][0]
