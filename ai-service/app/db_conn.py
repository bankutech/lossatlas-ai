from __future__ import annotations

import ssl
from contextlib import contextmanager
from dataclasses import dataclass
from urllib.parse import parse_qs, unquote, urlparse

import pg8000.dbapi

_DEFAULT_SSL_CONTEXT = ssl.create_default_context()


@dataclass(frozen=True)
class PgConnParams:
    host: str
    port: int
    database: str
    user: str
    password: str
    sslmode: str


def parse_database_url(url: str) -> PgConnParams:
    cleaned = url.strip().replace("postgresql+pg8000://", "postgresql://")
    parsed = urlparse(cleaned)
    if parsed.scheme not in ("postgres", "postgresql"):
        raise ValueError(f"Unsupported database URL scheme '{parsed.scheme}'. Expected postgresql://.")

    host = parsed.hostname or "localhost"
    port = int(parsed.port or 5432)
    database = parsed.path.lstrip("/") or "lossatlas"
    user = unquote(parsed.username or "")
    password = unquote(parsed.password or "")
    qs = parse_qs(parsed.query)
    sslmode = (qs.get("sslmode", ["prefer"])[0] or "prefer").lower()
    return PgConnParams(host=host, port=port, database=database, user=user, password=password, sslmode=sslmode)


def open_pg_connection(database_url: str, timeout: float = 30.0) -> pg8000.dbapi.Connection:
    p = parse_database_url(database_url)
    if p.sslmode == "disable":
        return pg8000.dbapi.connect(
            user=p.user, password=p.password, host=p.host, port=p.port,
            database=p.database, ssl_context=None, timeout=timeout,
        )

    if p.sslmode in ("require", "verify-ca", "verify-full"):
        return pg8000.dbapi.connect(
            user=p.user, password=p.password, host=p.host, port=p.port,
            database=p.database, ssl_context=_DEFAULT_SSL_CONTEXT, timeout=timeout,
        )

    try:
        return pg8000.dbapi.connect(
            user=p.user, password=p.password, host=p.host, port=p.port,
            database=p.database, ssl_context=_DEFAULT_SSL_CONTEXT, timeout=timeout,
        )
    except Exception:
        return pg8000.dbapi.connect(
            user=p.user, password=p.password, host=p.host, port=p.port,
            database=p.database, ssl_context=None, timeout=timeout,
        )


@contextmanager
def transaction(conn: pg8000.dbapi.Connection):
    try:
        yield conn
        conn.commit()
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        raise


def fetchone_dict(cur: pg8000.dbapi.Cursor) -> dict | None:
    row = cur.fetchone()
    if row is None or cur.description is None:
        return None
    cols = [d[0] for d in cur.description]
    return dict(zip(cols, row))
