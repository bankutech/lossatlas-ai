from __future__ import annotations

import os
import signal
import subprocess
import sys
import time
from typing import Sequence

import structlog

log = structlog.get_logger()


def _spawn(module_args: Sequence[str]) -> subprocess.Popen[bytes]:
    return subprocess.Popen([sys.executable, "-u", "-m", *module_args])


def run_supervisor(poll_interval: float = 2.0, max_backoff: float = 30.0) -> int:
    """
    Native Azure App Service supervisor (zero Docker) ensuring both the FastAPI
    internal inference endpoint and the PostgreSQL SKIP LOCKED background worker run
    inside the Python App Service instance.
    """
    port = os.getenv("PORT") or os.getenv("AI_PORT") or "8000"
    stop_requested = False
    worker_backoff = 1.0

    def _on_signal(signum, _frame):
        nonlocal stop_requested
        stop_requested = True
        log.info("cloud_runner_shutdown", signal=signum)

    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGTERM, _on_signal)

    api_proc = _spawn(["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", str(port)])
    worker_proc = _spawn(["app.worker"])
    log.info("cloud_runner_started", api_pid=api_proc.pid, worker_pid=worker_proc.pid, port=port)

    try:
        while not stop_requested:
            api_rc = api_proc.poll()
            if api_rc is not None:
                log.error("cloud_runner_api_exited", returncode=api_rc)
                return api_rc if api_rc != 0 else 1

            worker_rc = worker_proc.poll()
            if worker_rc is not None and not stop_requested:
                log.warning("cloud_runner_worker_restarting", returncode=worker_rc, backoff_s=worker_backoff)
                time.sleep(worker_backoff)
                worker_backoff = min(max_backoff, worker_backoff * 2.0)
                worker_proc = _spawn(["app.worker"])
                log.info("cloud_runner_worker_restarted", worker_pid=worker_proc.pid)
            else:
                worker_backoff = 1.0

            time.sleep(poll_interval)
    finally:
        for proc in (worker_proc, api_proc):
            if proc.poll() is None:
                proc.terminate()
        for proc in (worker_proc, api_proc):
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
    return 0


if __name__ == "__main__":
    raise SystemExit(run_supervisor())
