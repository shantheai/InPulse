"""SQLite WAL persistence layer for IN-PULSE (stdlib sqlite3, 9 tables, parameterized SQL only)."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional
from zoneinfo import ZoneInfo

from backend import config
from backend.schemas import (
    AlertMetric,
    AlertOperator,
    AlertRule,
    AppSettings,
    CandleBar,
    DataSource,
    Direction,
    Exchange,
    ExitReason,
    FactorBreakdown,
    PaperPosition,
    SignalRecord,
    SignalStatus,
    TriggeredAlert,
    Watchlist,
    WatchlistItem,
)

IST = ZoneInfo(config.IST_TZ_NAME)


def utc_ms_now() -> int:
    return int(time.time() * 1000)


def ist_iso_now(ts_ms: Optional[int] = None) -> str:
    if ts_ms is None:
        return datetime.now(timezone.utc).astimezone(IST).isoformat()
    return datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc).astimezone(IST).isoformat()


def get_db_path() -> Path:
    """Resolve DB path dynamically from INPULSE_DB_PATH env var or config.DB_PATH."""
    return Path(os.environ.get("INPULSE_DB_PATH", str(config.DB_PATH)))


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS watchlists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS watchlist_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    watchlist_id INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL DEFAULT 'NSE',
    sort_order INTEGER NOT NULL DEFAULT 0,
    added_at_ms INTEGER NOT NULL,
    FOREIGN KEY (watchlist_id) REFERENCES watchlists(id) ON DELETE CASCADE,
    UNIQUE (watchlist_id, symbol, exchange)
);

CREATE TABLE IF NOT EXISTS alert_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL DEFAULT 'NSE',
    metric TEXT NOT NULL,
    operator TEXT NOT NULL,
    threshold REAL NOT NULL,
    cooldown_sec INTEGER NOT NULL DEFAULT 300,
    enabled INTEGER NOT NULL DEFAULT 1,
    notes TEXT,
    last_triggered_at_ms INTEGER,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS triggered_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_id INTEGER,
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL,
    metric TEXT,
    message TEXT NOT NULL,
    value REAL NOT NULL,
    severity TEXT NOT NULL DEFAULT 'INFO',
    source TEXT NOT NULL,
    acknowledged INTEGER NOT NULL DEFAULT 0,
    triggered_at_ist TEXT NOT NULL,
    triggered_at_ms INTEGER NOT NULL,
    FOREIGN KEY (rule_id) REFERENCES alert_rules(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS signals (
    id TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL,
    direction TEXT NOT NULL,
    setup_type TEXT NOT NULL,
    timeframe TEXT NOT NULL DEFAULT '5m',
    confidence INTEGER NOT NULL,
    bias_score REAL NOT NULL DEFAULT 0.0,
    entry_low REAL NOT NULL,
    entry_high REAL NOT NULL,
    entry_ref REAL NOT NULL,
    stop_loss REAL NOT NULL,
    target_1 REAL NOT NULL,
    target_2 REAL NOT NULL,
    rr_t1 REAL NOT NULL,
    rr_t2 REAL NOT NULL,
    invalidation TEXT NOT NULL,
    rationale TEXT NOT NULL,
    factors_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    hit_level TEXT,
    outcome_pnl_pct REAL,
    created_at_ist TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    expires_at_ist TEXT,
    resolved_at_ist TEXT,
    resolved_price REAL,
    source TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS candles (
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL,
    tf TEXT NOT NULL,
    ts INTEGER NOT NULL,
    open REAL NOT NULL,
    high REAL NOT NULL,
    low REAL NOT NULL,
    close REAL NOT NULL,
    volume REAL NOT NULL DEFAULT 0.0,
    source TEXT NOT NULL,
    PRIMARY KEY (symbol, exchange, tf, ts)
);

CREATE TABLE IF NOT EXISTS paper_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL,
    side TEXT NOT NULL,
    qty INTEGER NOT NULL,
    fill_price REAL NOT NULL,
    charges REAL NOT NULL DEFAULT 0.0,
    position_id INTEGER,
    action TEXT NOT NULL,
    notes TEXT,
    executed_at_ist TEXT NOT NULL,
    executed_at_ms INTEGER NOT NULL,
    source TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_positions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL,
    side TEXT NOT NULL,
    qty INTEGER NOT NULL,
    entry_price REAL NOT NULL,
    current_ltp REAL,
    stop_loss REAL,
    target REAL,
    entry_charges REAL NOT NULL DEFAULT 0.0,
    exit_price REAL,
    exit_charges REAL NOT NULL DEFAULT 0.0,
    unrealized_pnl REAL NOT NULL DEFAULT 0.0,
    realized_pnl REAL NOT NULL DEFAULT 0.0,
    net_pnl REAL NOT NULL DEFAULT 0.0,
    exit_reason TEXT,
    status TEXT NOT NULL DEFAULT 'OPEN',
    linked_signal_id TEXT,
    notes TEXT,
    opened_at_ist TEXT NOT NULL,
    opened_at_ms INTEGER NOT NULL,
    closed_at_ist TEXT,
    closed_at_ms INTEGER,
    source TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS security_master (
    isin TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    bse_code TEXT,
    company_name TEXT NOT NULL,
    exchange TEXT NOT NULL DEFAULT 'NSE',
    series TEXT NOT NULL DEFAULT 'EQ',
    series_class TEXT NOT NULL DEFAULT 'EQ',
    lot_size INTEGER NOT NULL DEFAULT 1,
    sector TEXT NOT NULL DEFAULT 'NSE Equity',
    is_fno INTEGER NOT NULL DEFAULT 0,
    intraday_eligible INTEGER NOT NULL DEFAULT 1,
    trading_status TEXT NOT NULL DEFAULT 'ACTIVE',
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_predictions (
    id TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL DEFAULT 'NSE',
    horizon TEXT NOT NULL DEFAULT '15m',
    horizon_bars INTEGER NOT NULL DEFAULT 3,
    model_version TEXT NOT NULL,
    action TEXT NOT NULL,
    p_bull REAL NOT NULL,
    p_bear REAL NOT NULL,
    p_side REAL NOT NULL,
    entry_price REAL NOT NULL,
    target_price REAL NOT NULL,
    stop_loss REAL NOT NULL,
    outcome TEXT NOT NULL DEFAULT 'PENDING',
    resolved_price REAL,
    pnl_pct REAL,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    resolved_at_ms INTEGER,
    source TEXT NOT NULL DEFAULT 'BACKEND_ML'
);

CREATE INDEX IF NOT EXISTS idx_watchlist_items_wl ON watchlist_items(watchlist_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_alert_rules_enabled ON alert_rules(enabled, symbol);
CREATE INDEX IF NOT EXISTS idx_triggered_alerts_ms ON triggered_alerts(triggered_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_signals_status_ms ON signals(status, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_signals_lookup ON signals(symbol, setup_type, direction, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_candles_lookup ON candles(symbol, exchange, tf, ts DESC);
CREATE INDEX IF NOT EXISTS idx_paper_positions_status ON paper_positions(status, opened_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_paper_orders_pos ON paper_orders(position_id, executed_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_sec_master_symbol ON security_master(symbol);
CREATE INDEX IF NOT EXISTS idx_sec_master_series ON security_master(series_class, intraday_eligible);
CREATE INDEX IF NOT EXISTS idx_ai_pred_status ON ai_predictions(outcome, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_ai_pred_sym ON ai_predictions(symbol, created_at_ms DESC);
"""


class Database:
    """Thread-safe SQLite WAL database wrapper for IN-PULSE."""

    def __init__(self, db_path: Path | str | None = None) -> None:
        self._explicit_path = Path(db_path) if db_path is not None else None
        self.path: Path = self._explicit_path if self._explicit_path is not None else get_db_path()
        self._lock = threading.RLock()
        self._conn: Optional[sqlite3.Connection] = None
        self.init_schema()

    def _connect(self) -> sqlite3.Connection:
        if self._conn is not None:
            return self._conn
        if self._explicit_path is None:
            self.path = get_db_path()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.path), timeout=5.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA synchronous = NORMAL;")
        conn.execute("PRAGMA foreign_keys = ON;")
        conn.execute("PRAGMA busy_timeout = 5000;")
        self._conn = conn
        return conn

    def init_schema(self) -> None:
        """Create all 11 tables idempotently and seed watchlists + 2,669-stock security master if empty."""
        with self._lock:
            conn = self._connect()
            conn.executescript(SCHEMA_SQL)
            conn.commit()
            self._seed_default_watchlists(conn)
            self._seed_security_master(conn)

    def _seed_security_master(self, conn: sqlite3.Connection) -> None:
        count_row = conn.execute("SELECT COUNT(*) AS cnt FROM security_master").fetchone()
        if count_row and int(count_row["cnt"]) > 0:
            return
        master_path = Path(__file__).resolve().parents[1] / "frontend" / "src" / "lib" / "localEngine" / "nseMasterData.json"
        if not master_path.exists():
            return
        try:
            raw_rows = json.loads(master_path.read_text(encoding="utf-8"))
        except Exception:
            return
        core_by_sym = {str(item["symbol"]).upper(): item for item in config.UNIVERSE_STOCKS}
        now_ms = utc_ms_now()
        payload = []
        for entry in raw_rows:
            if not isinstance(entry, list) or len(entry) < 5:
                continue
            sym = str(entry[0]).strip().upper()
            name = str(entry[1]).strip()
            series = str(entry[2]).strip().upper()
            isin = str(entry[3]).strip().upper()
            lot = int(entry[4] or 1)
            s_class = "EQ" if series == "EQ" else ("BE" if series in ("BE", "BZ") else ("SME" if series in ("SM", "ST", "SZ") else "OTHER"))
            core = core_by_sym.get(sym)
            payload.append((
                isin,
                sym,
                core.get("bse_code") if core else None,
                name,
                "NSE",
                series,
                s_class,
                lot,
                str(core.get("sector", "NSE Equity")) if core else "NSE Equity",
                1 if (core and core.get("is_fno")) else 0,
                1 if s_class == "EQ" else 0,
                "ACTIVE",
                now_ms,
            ))
        if payload:
            conn.executemany(
                """
                INSERT OR IGNORE INTO security_master (
                    isin, symbol, bse_code, company_name, exchange, series,
                    series_class, lot_size, sector, is_fno, intraday_eligible,
                    trading_status, updated_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                payload,
            )
            conn.commit()

    def _seed_default_watchlists(self, conn: sqlite3.Connection) -> None:
        count_row = conn.execute("SELECT COUNT(*) AS cnt FROM watchlists").fetchone()
        if count_row and int(count_row["cnt"]) > 0:
            return
        now_ms = utc_ms_now()
        for wl in config.DEFAULT_WATCHLISTS:
            cursor = conn.execute(
                "INSERT OR IGNORE INTO watchlists (name, is_default, created_at_ms) VALUES (?, ?, ?)",
                (str(wl["name"]), 1 if wl.get("is_default") else 0, now_ms),
            )
            if cursor.lastrowid:
                wl_id = int(cursor.lastrowid)
            else:
                row = conn.execute(
                    "SELECT id FROM watchlists WHERE name = ?", (str(wl["name"]),)
                ).fetchone()
                if not row:
                    continue
                wl_id = int(row["id"])
            for order, sym in enumerate(wl.get("symbols", [])):
                canon, _ = config.resolve_symbol_alias(str(sym))
                conn.execute(
                    """
                    INSERT OR IGNORE INTO watchlist_items
                        (watchlist_id, symbol, exchange, sort_order, added_at_ms)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (wl_id, canon, "NSE", order, now_ms),
                )
        conn.commit()

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    def health_check(self) -> dict[str, Any]:
        """Verify DB connectivity and journal mode."""
        with self._lock:
            conn = self._connect()
            row = conn.execute("PRAGMA journal_mode;").fetchone()
            mode = str(row[0]).lower() if row else "unknown"
            tables_rows = conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
            ).fetchall()
            return {
                "ok": True,
                "path": str(self.path),
                "journal_mode": mode,
                "tables": [str(r["name"]) for r in tables_rows],
            }

    # ------------------------------------------------------------------
    # Watchlists CRUD
    # ------------------------------------------------------------------
    def list_watchlists(self) -> list[Watchlist]:
        with self._lock:
            conn = self._connect()
            wl_rows = conn.execute(
                "SELECT id, name, is_default, created_at_ms FROM watchlists ORDER BY is_default DESC, id ASC"
            ).fetchall()
            item_rows = conn.execute(
                "SELECT id, watchlist_id, symbol, exchange, sort_order, added_at_ms "
                "FROM watchlist_items ORDER BY watchlist_id ASC, sort_order ASC, id ASC"
            ).fetchall()
            items_by_wl: dict[int, list[WatchlistItem]] = {}
            for r in item_rows:
                wl_id = int(r["watchlist_id"])
                items_by_wl.setdefault(wl_id, []).append(
                    WatchlistItem(
                        id=int(r["id"]),
                        watchlist_id=wl_id,
                        symbol=str(r["symbol"]),
                        exchange=Exchange(str(r["exchange"])),
                        sort_order=int(r["sort_order"]),
                        added_at_ms=int(r["added_at_ms"]),
                    )
                )
            return [
                Watchlist(
                    id=int(r["id"]),
                    name=str(r["name"]),
                    is_default=bool(r["is_default"]),
                    created_at_ms=int(r["created_at_ms"]),
                    items=items_by_wl.get(int(r["id"]), []),
                )
                for r in wl_rows
            ]

    def get_watchlist(self, watchlist_id: int) -> Optional[Watchlist]:
        for wl in self.list_watchlists():
            if wl.id == watchlist_id:
                return wl
        return None

    def create_watchlist(self, name: str, is_default: bool = False) -> Watchlist:
        clean_name = name.strip()
        if not clean_name:
            raise ValueError("Watchlist name cannot be empty.")
        now_ms = utc_ms_now()
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    "INSERT INTO watchlists (name, is_default, created_at_ms) VALUES (?, ?, ?)",
                    (clean_name, 1 if is_default else 0, now_ms),
                )
                conn.commit()
            except sqlite3.IntegrityError as exc:
                raise ValueError(f"Watchlist '{clean_name}' already exists.") from exc
            return Watchlist(
                id=int(cur.lastrowid),
                name=clean_name,
                is_default=is_default,
                created_at_ms=now_ms,
                items=[],
            )

    def delete_watchlist(self, watchlist_id: int) -> bool:
        with self._lock:
            conn = self._connect()
            cur = conn.execute("DELETE FROM watchlists WHERE id = ?", (watchlist_id,))
            conn.commit()
            return cur.rowcount > 0

    def add_watchlist_item(
        self, watchlist_id: int, symbol: str, exchange: str = "NSE"
    ) -> WatchlistItem:
        canon, _ = config.resolve_symbol_alias(symbol)
        if not canon:
            raise ValueError("Symbol cannot be empty.")
        ex = Exchange(exchange.strip().upper()).value
        now_ms = utc_ms_now()
        with self._lock:
            conn = self._connect()
            wl = conn.execute("SELECT id FROM watchlists WHERE id = ?", (watchlist_id,)).fetchone()
            if not wl:
                raise KeyError(f"Watchlist {watchlist_id} not found.")
            existing = conn.execute(
                "SELECT id, watchlist_id, symbol, exchange, sort_order, added_at_ms "
                "FROM watchlist_items WHERE watchlist_id = ? AND symbol = ? AND exchange = ?",
                (watchlist_id, canon, ex),
            ).fetchone()
            if existing:
                return WatchlistItem(
                    id=int(existing["id"]),
                    watchlist_id=int(existing["watchlist_id"]),
                    symbol=str(existing["symbol"]),
                    exchange=Exchange(str(existing["exchange"])),
                    sort_order=int(existing["sort_order"]),
                    added_at_ms=int(existing["added_at_ms"]),
                )
            max_ord_row = conn.execute(
                "SELECT COALESCE(MAX(sort_order), -1) AS mx FROM watchlist_items WHERE watchlist_id = ?",
                (watchlist_id,),
            ).fetchone()
            next_ord = int(max_ord_row["mx"]) + 1 if max_ord_row else 0
            cur = conn.execute(
                """
                INSERT INTO watchlist_items (watchlist_id, symbol, exchange, sort_order, added_at_ms)
                VALUES (?, ?, ?, ?, ?)
                """,
                (watchlist_id, canon, ex, next_ord, now_ms),
            )
            conn.commit()
            return WatchlistItem(
                id=int(cur.lastrowid),
                watchlist_id=watchlist_id,
                symbol=canon,
                exchange=Exchange(ex),
                sort_order=next_ord,
                added_at_ms=now_ms,
            )

    def remove_watchlist_item(
        self, watchlist_id: int, symbol: str, exchange: Optional[str] = None
    ) -> bool:
        canon, _ = config.resolve_symbol_alias(symbol)
        with self._lock:
            conn = self._connect()
            if exchange:
                ex = Exchange(exchange.strip().upper()).value
                cur = conn.execute(
                    "DELETE FROM watchlist_items WHERE watchlist_id = ? AND symbol = ? AND exchange = ?",
                    (watchlist_id, canon, ex),
                )
            else:
                cur = conn.execute(
                    "DELETE FROM watchlist_items WHERE watchlist_id = ? AND symbol = ?",
                    (watchlist_id, canon),
                )
            conn.commit()
            return cur.rowcount > 0

    # ------------------------------------------------------------------
    # Alert Rules & Triggered Alerts CRUD
    # ------------------------------------------------------------------
    def _row_to_alert_rule(self, r: sqlite3.Row) -> AlertRule:
        return AlertRule(
            id=int(r["id"]),
            symbol=str(r["symbol"]),
            exchange=Exchange(str(r["exchange"])),
            metric=AlertMetric(str(r["metric"])),
            operator=AlertOperator(str(r["operator"])),
            threshold=float(r["threshold"]),
            cooldown_sec=int(r["cooldown_sec"]),
            enabled=bool(r["enabled"]),
            notes=r["notes"],
            last_triggered_at_ms=int(r["last_triggered_at_ms"]) if r["last_triggered_at_ms"] is not None else None,
            created_at_ms=int(r["created_at_ms"]),
        )

    def list_alert_rules(self, enabled_only: bool = False) -> list[AlertRule]:
        with self._lock:
            conn = self._connect()
            if enabled_only:
                rows = conn.execute(
                    "SELECT * FROM alert_rules WHERE enabled = 1 ORDER BY id DESC"
                ).fetchall()
            else:
                rows = conn.execute("SELECT * FROM alert_rules ORDER BY id DESC").fetchall()
            return [self._row_to_alert_rule(r) for r in rows]

    def get_alert_rule(self, rule_id: int) -> Optional[AlertRule]:
        with self._lock:
            conn = self._connect()
            row = conn.execute("SELECT * FROM alert_rules WHERE id = ?", (rule_id,)).fetchone()
            return self._row_to_alert_rule(row) if row else None

    def create_alert_rule(self, rule: AlertRule) -> AlertRule:
        canon, _ = config.resolve_symbol_alias(rule.symbol)
        if not canon:
            raise ValueError("Alert symbol cannot be empty.")
        now_ms = utc_ms_now()
        with self._lock:
            conn = self._connect()
            cur = conn.execute(
                """
                INSERT INTO alert_rules
                    (symbol, exchange, metric, operator, threshold, cooldown_sec, enabled, notes, last_triggered_at_ms, created_at_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
                """,
                (
                    canon,
                    rule.exchange.value,
                    rule.metric.value,
                    rule.operator.value,
                    float(rule.threshold),
                    int(rule.cooldown_sec),
                    1 if rule.enabled else 0,
                    rule.notes,
                    now_ms,
                ),
            )
            conn.commit()
            return self.get_alert_rule(int(cur.lastrowid))  # type: ignore[return-value]

    def update_alert_rule(self, rule_id: int, updates: dict[str, Any]) -> Optional[AlertRule]:
        allowed = {"symbol", "exchange", "metric", "operator", "threshold", "cooldown_sec", "enabled", "notes", "last_triggered_at_ms"}
        cols: list[str] = []
        vals: list[Any] = []
        for k, v in updates.items():
            if k not in allowed:
                continue
            if k == "symbol" and v is not None:
                canon, _ = config.resolve_symbol_alias(str(v))
                v = canon
            elif k == "exchange" and v is not None:
                v = Exchange(v.value if isinstance(v, Exchange) else str(v).upper()).value
            elif k == "metric" and v is not None:
                v = AlertMetric(v.value if isinstance(v, AlertMetric) else str(v).upper()).value
            elif k == "operator" and v is not None:
                v = AlertOperator(v.value if isinstance(v, AlertOperator) else str(v).upper()).value
            elif k == "enabled" and v is not None:
                v = 1 if bool(v) else 0
            elif k == "threshold" and v is not None:
                v = float(v)
            elif k == "cooldown_sec" and v is not None:
                if int(v) < 10:
                    raise ValueError("cooldown_sec must be >= 10")
                v = int(v)
            cols.append(f"{k} = ?")
            vals.append(v)
        if not cols:
            return self.get_alert_rule(rule_id)
        vals.append(rule_id)
        with self._lock:
            conn = self._connect()
            cur = conn.execute(
                f"UPDATE alert_rules SET {', '.join(cols)} WHERE id = ?",  # noqa: S608 - cols from static allowlist
                tuple(vals),
            )
            conn.commit()
            if cur.rowcount == 0:
                return None
            return self.get_alert_rule(rule_id)

    def delete_alert_rule(self, rule_id: int) -> bool:
        with self._lock:
            conn = self._connect()
            cur = conn.execute("DELETE FROM alert_rules WHERE id = ?", (rule_id,))
            conn.commit()
            return cur.rowcount > 0

    def _row_to_triggered_alert(self, r: sqlite3.Row) -> TriggeredAlert:
        return TriggeredAlert(
            id=int(r["id"]),
            rule_id=int(r["rule_id"]) if r["rule_id"] is not None else None,
            symbol=str(r["symbol"]),
            exchange=Exchange(str(r["exchange"])),
            metric=AlertMetric(str(r["metric"])) if r["metric"] else None,
            message=str(r["message"]),
            value=float(r["value"]),
            severity=str(r["severity"]),  # type: ignore[arg-type]
            source=DataSource(str(r["source"])),
            acknowledged=bool(r["acknowledged"]),
            triggered_at_ist=str(r["triggered_at_ist"]),
            triggered_at_ms=int(r["triggered_at_ms"]),
        )

    def insert_triggered_alert(
        self,
        *,
        rule_id: Optional[int],
        symbol: str,
        exchange: Exchange | str,
        metric: Optional[AlertMetric | str],
        message: str,
        value: float,
        severity: str = "INFO",
        source: DataSource | str,
        triggered_at_ms: Optional[int] = None,
    ) -> TriggeredAlert:
        ts_ms = triggered_at_ms if triggered_at_ms is not None else utc_ms_now()
        ts_ist = ist_iso_now(ts_ms)
        ex_val = exchange.value if isinstance(exchange, Exchange) else str(exchange).upper()
        metric_val = (
            metric.value if isinstance(metric, AlertMetric) else (str(metric).upper() if metric else None)
        )
        src_val = source.value if isinstance(source, DataSource) else str(source).upper()
        sev = severity.upper() if severity.upper() in ("INFO", "WARNING", "CRITICAL") else "INFO"
        with self._lock:
            conn = self._connect()
            cur = conn.execute(
                """
                INSERT INTO triggered_alerts
                    (rule_id, symbol, exchange, metric, message, value, severity, source, acknowledged, triggered_at_ist, triggered_at_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
                """,
                (rule_id, symbol, ex_val, metric_val, message, float(value), sev, src_val, ts_ist, ts_ms),
            )
            if rule_id is not None:
                conn.execute(
                    "UPDATE alert_rules SET last_triggered_at_ms = ? WHERE id = ?",
                    (ts_ms, rule_id),
                )
            conn.commit()
            row = conn.execute(
                "SELECT * FROM triggered_alerts WHERE id = ?", (int(cur.lastrowid),)
            ).fetchone()
            return self._row_to_triggered_alert(row)

    def list_triggered_alerts(self, limit: int = 50, unacked_only: bool = False) -> list[TriggeredAlert]:
        safe_limit = max(1, min(int(limit), 500))
        with self._lock:
            conn = self._connect()
            if unacked_only:
                rows = conn.execute(
                    "SELECT * FROM triggered_alerts WHERE acknowledged = 0 ORDER BY triggered_at_ms DESC, id DESC LIMIT ?",
                    (safe_limit,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM triggered_alerts ORDER BY triggered_at_ms DESC, id DESC LIMIT ?",
                    (safe_limit,),
                ).fetchall()
            return [self._row_to_triggered_alert(r) for r in rows]

    def acknowledge_alert(self, alert_id: int) -> Optional[TriggeredAlert]:
        with self._lock:
            conn = self._connect()
            cur = conn.execute(
                "UPDATE triggered_alerts SET acknowledged = 1 WHERE id = ?", (alert_id,)
            )
            conn.commit()
            if cur.rowcount == 0:
                return None
            row = conn.execute("SELECT * FROM triggered_alerts WHERE id = ?", (alert_id,)).fetchone()
            return self._row_to_triggered_alert(row) if row else None

    # ------------------------------------------------------------------
    # Signals Persistence
    # ------------------------------------------------------------------
    def _row_to_signal(self, r: sqlite3.Row) -> SignalRecord:
        factors_data = json.loads(str(r["factors_json"]))
        return SignalRecord(
            id=str(r["id"]),
            symbol=str(r["symbol"]),
            exchange=Exchange(str(r["exchange"])),
            direction=Direction(str(r["direction"])),
            setup_type=str(r["setup_type"]),  # type: ignore[arg-type]
            timeframe=str(r["timeframe"]),
            confidence=int(r["confidence"]),
            bias_score=float(r["bias_score"]),
            entry_zone={
                "low": float(r["entry_low"]),
                "high": float(r["entry_high"]),
                "ref": float(r["entry_ref"]),
            },
            stop_loss=float(r["stop_loss"]),
            target_1=float(r["target_1"]),
            target_2=float(r["target_2"]),
            rr_t1=float(r["rr_t1"]),
            rr_t2=float(r["rr_t2"]),
            invalidation=str(r["invalidation"]),
            rationale=str(r["rationale"]),
            factors=FactorBreakdown(**factors_data),
            status=SignalStatus(str(r["status"])),
            hit_level=r["hit_level"],  # type: ignore[arg-type]
            outcome_pnl_pct=float(r["outcome_pnl_pct"]) if r["outcome_pnl_pct"] is not None else None,
            created_at_ist=str(r["created_at_ist"]),
            created_at_ms=int(r["created_at_ms"]),
            expires_at_ist=r["expires_at_ist"],
            resolved_at_ist=r["resolved_at_ist"],
            resolved_price=float(r["resolved_price"]) if r["resolved_price"] is not None else None,
            source=DataSource(str(r["source"])),
        )

    def upsert_signal(self, sig: SignalRecord | dict[str, Any]) -> bool:
        """Insert a signal if its ID doesn't exist yet. Returns True if newly inserted."""
        model = sig if isinstance(sig, SignalRecord) else SignalRecord(**sig)
        with self._lock:
            conn = self._connect()
            cur = conn.execute(
                """
                INSERT OR IGNORE INTO signals (
                    id, symbol, exchange, direction, setup_type, timeframe, confidence, bias_score,
                    entry_low, entry_high, entry_ref, stop_loss, target_1, target_2, rr_t1, rr_t2,
                    invalidation, rationale, factors_json, status, hit_level, outcome_pnl_pct,
                    created_at_ist, created_at_ms, expires_at_ist, resolved_at_ist, resolved_price, source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    model.id,
                    model.symbol,
                    model.exchange.value,
                    model.direction.value,
                    model.setup_type.value,
                    model.timeframe,
                    model.confidence,
                    model.bias_score,
                    model.entry_zone.low,
                    model.entry_zone.high,
                    model.entry_zone.ref,
                    model.stop_loss,
                    model.target_1,
                    model.target_2,
                    model.rr_t1,
                    model.rr_t2,
                    model.invalidation,
                    model.rationale,
                    json.dumps(model.factors.model_dump()),
                    model.status.value,
                    model.hit_level,
                    model.outcome_pnl_pct,
                    model.created_at_ist,
                    model.created_at_ms,
                    model.expires_at_ist,
                    model.resolved_at_ist,
                    model.resolved_price,
                    model.source.value,
                ),
            )
            conn.commit()
            return cur.rowcount > 0

    def update_signal_resolution(
        self,
        signal_id: str,
        *,
        status: SignalStatus | str,
        hit_level: Optional[str] = None,
        resolved_price: Optional[float] = None,
        resolved_at_ist: Optional[str] = None,
        outcome_pnl_pct: Optional[float] = None,
    ) -> bool:
        st_val = status.value if isinstance(status, SignalStatus) else str(status).upper()
        with self._lock:
            conn = self._connect()
            cur = conn.execute(
                """
                UPDATE signals
                SET status = ?, hit_level = ?, resolved_price = ?, resolved_at_ist = ?, outcome_pnl_pct = ?
                WHERE id = ?
                """,
                (st_val, hit_level, resolved_price, resolved_at_ist, outcome_pnl_pct, signal_id),
            )
            conn.commit()
            return cur.rowcount > 0

    def list_signals(
        self,
        status: str = "ALL",
        limit: int = 50,
        symbol: Optional[str] = None,
    ) -> list[SignalRecord]:
        safe_limit = max(1, min(int(limit), 500))
        clauses: list[str] = []
        params: list[Any] = []
        st = status.strip().upper() if status else "ALL"
        if st != "ALL":
            clauses.append("status = ?")
            params.append(st)
        if symbol:
            canon, _ = config.resolve_symbol_alias(symbol)
            clauses.append("symbol = ?")
            params.append(canon)
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(safe_limit)
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                f"SELECT * FROM signals {where_sql} ORDER BY created_at_ms DESC LIMIT ?",  # noqa: S608
                tuple(params),
            ).fetchall()
            return [self._row_to_signal(r) for r in rows]

    def get_signal_counts(self) -> dict[str, int]:
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                "SELECT status, COUNT(*) AS cnt FROM signals GROUP BY status"
            ).fetchall()
            counts = {"ACTIVE": 0, "TARGET_HIT": 0, "STOPPED_OUT": 0, "EXPIRED": 0}
            for r in rows:
                counts[str(r["status"])] = int(r["cnt"])
            return counts

    # ------------------------------------------------------------------
    # Candles Cache
    # ------------------------------------------------------------------
    def save_candles(
        self,
        symbol: str,
        exchange: Exchange | str,
        tf: str,
        bars: list[CandleBar],
        source: DataSource | str,
    ) -> int:
        if not bars:
            return 0
        ex_val = exchange.value if isinstance(exchange, Exchange) else str(exchange).upper()
        src_val = source.value if isinstance(source, DataSource) else str(source).upper()
        canon, _ = config.resolve_symbol_alias(symbol)
        rows = [
            (canon, ex_val, tf, int(b.time), float(b.open), float(b.high), float(b.low), float(b.close), float(b.volume), src_val)
            for b in bars
        ]
        with self._lock:
            conn = self._connect()
            conn.executemany(
                """
                INSERT INTO candles (symbol, exchange, tf, ts, open, high, low, close, volume, source)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(symbol, exchange, tf, ts) DO UPDATE SET
                    open = excluded.open,
                    high = excluded.high,
                    low = excluded.low,
                    close = excluded.close,
                    volume = excluded.volume,
                    source = excluded.source
                """,
                rows,
            )
            conn.commit()
            return len(rows)

    def load_candles(
        self, symbol: str, exchange: Exchange | str, tf: str, limit: int = 300
    ) -> list[CandleBar]:
        ex_val = exchange.value if isinstance(exchange, Exchange) else str(exchange).upper()
        canon, _ = config.resolve_symbol_alias(symbol)
        safe_limit = max(1, min(int(limit), 2000))
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                """
                SELECT ts, open, high, low, close, volume
                FROM candles
                WHERE symbol = ? AND exchange = ? AND tf = ?
                ORDER BY ts DESC LIMIT ?
                """,
                (canon, ex_val, tf, safe_limit),
            ).fetchall()
            bars = [
                CandleBar(
                    time=int(r["ts"]),
                    open=float(r["open"]),
                    high=float(r["high"]),
                    low=float(r["low"]),
                    close=float(r["close"]),
                    volume=float(r["volume"]),
                )
                for r in reversed(rows)
            ]
            return bars

    # ------------------------------------------------------------------
    # Paper Orders & Positions
    # ------------------------------------------------------------------
    def _row_to_paper_position(self, r: sqlite3.Row) -> PaperPosition:
        return PaperPosition(
            id=int(r["id"]),
            symbol=str(r["symbol"]),
            exchange=Exchange(str(r["exchange"])),
            side=Direction(str(r["side"])),
            qty=int(r["qty"]),
            entry_price=float(r["entry_price"]),
            current_ltp=float(r["current_ltp"]) if r["current_ltp"] is not None else None,
            stop_loss=float(r["stop_loss"]) if r["stop_loss"] is not None else None,
            target=float(r["target"]) if r["target"] is not None else None,
            entry_charges=float(r["entry_charges"]),
            exit_price=float(r["exit_price"]) if r["exit_price"] is not None else None,
            exit_charges=float(r["exit_charges"]),
            unrealized_pnl=float(r["unrealized_pnl"]),
            realized_pnl=float(r["realized_pnl"]),
            net_pnl=float(r["net_pnl"]),
            exit_reason=ExitReason(str(r["exit_reason"])) if r["exit_reason"] else None,
            status=str(r["status"]),  # type: ignore[arg-type]
            linked_signal_id=r["linked_signal_id"],
            notes=r["notes"],
            opened_at_ist=str(r["opened_at_ist"]),
            opened_at_ms=int(r["opened_at_ms"]),
            closed_at_ist=r["closed_at_ist"],
            closed_at_ms=int(r["closed_at_ms"]) if r["closed_at_ms"] is not None else None,
            source=DataSource(str(r["source"])),
        )

    def create_paper_position(
        self,
        *,
        symbol: str,
        exchange: Exchange,
        side: Direction,
        order_side: str,
        qty: int,
        entry_price: float,
        stop_loss: Optional[float],
        target: Optional[float],
        entry_charges: float,
        linked_signal_id: Optional[str],
        notes: Optional[str],
        source: DataSource,
    ) -> PaperPosition:
        ts_ms = utc_ms_now()
        ts_ist = ist_iso_now(ts_ms)
        with self._lock:
            conn = self._connect()
            cur = conn.execute(
                """
                INSERT INTO paper_positions (
                    symbol, exchange, side, qty, entry_price, current_ltp, stop_loss, target,
                    entry_charges, exit_price, exit_charges, unrealized_pnl, realized_pnl, net_pnl,
                    exit_reason, status, linked_signal_id, notes, opened_at_ist, opened_at_ms,
                    closed_at_ist, closed_at_ms, source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0.0, 0.0, 0.0, ?, NULL, 'OPEN', ?, ?, ?, ?, NULL, NULL, ?)
                """,
                (
                    symbol,
                    exchange.value,
                    side.value,
                    int(qty),
                    float(entry_price),
                    float(entry_price),
                    float(stop_loss) if stop_loss is not None else None,
                    float(target) if target is not None else None,
                    float(entry_charges),
                    round(-float(entry_charges), 2),
                    linked_signal_id,
                    notes,
                    ts_ist,
                    ts_ms,
                    source.value,
                ),
            )
            pos_id = int(cur.lastrowid)
            conn.execute(
                """
                INSERT INTO paper_orders (
                    symbol, exchange, side, qty, fill_price, charges, position_id, action, notes,
                    executed_at_ist, executed_at_ms, source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?)
                """,
                (
                    symbol,
                    exchange.value,
                    order_side,
                    int(qty),
                    float(entry_price),
                    float(entry_charges),
                    pos_id,
                    notes,
                    ts_ist,
                    ts_ms,
                    source.value,
                ),
            )
            conn.commit()
            row = conn.execute("SELECT * FROM paper_positions WHERE id = ?", (pos_id,)).fetchone()
            return self._row_to_paper_position(row)

    def get_paper_position(self, position_id: int) -> Optional[PaperPosition]:
        with self._lock:
            conn = self._connect()
            row = conn.execute(
                "SELECT * FROM paper_positions WHERE id = ?", (position_id,)
            ).fetchone()
            return self._row_to_paper_position(row) if row else None

    def list_paper_positions(self, status: Optional[str] = None) -> list[PaperPosition]:
        with self._lock:
            conn = self._connect()
            if status:
                st = status.strip().upper()
                rows = conn.execute(
                    "SELECT * FROM paper_positions WHERE status = ? ORDER BY opened_at_ms DESC, id DESC",
                    (st,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM paper_positions ORDER BY opened_at_ms DESC, id DESC"
                ).fetchall()
            return [self._row_to_paper_position(r) for r in rows]

    def update_paper_position_mtm(
        self, position_id: int, current_ltp: float, unrealized_pnl: float, net_pnl: float
    ) -> None:
        with self._lock:
            conn = self._connect()
            conn.execute(
                """
                UPDATE paper_positions
                SET current_ltp = ?, unrealized_pnl = ?, net_pnl = ?
                WHERE id = ? AND status = 'OPEN'
                """,
                (float(current_ltp), float(unrealized_pnl), float(net_pnl), position_id),
            )
            conn.commit()

    def close_paper_position(
        self,
        position_id: int,
        *,
        exit_price: float,
        exit_charges: float,
        realized_pnl: float,
        net_pnl: float,
        exit_reason: ExitReason,
        order_side: str,
        source: DataSource,
    ) -> Optional[PaperPosition]:
        ts_ms = utc_ms_now()
        ts_ist = ist_iso_now(ts_ms)
        with self._lock:
            conn = self._connect()
            row = conn.execute(
                "SELECT * FROM paper_positions WHERE id = ?", (position_id,)
            ).fetchone()
            if not row or str(row["status"]) != "OPEN":
                return None
            conn.execute(
                """
                UPDATE paper_positions
                SET current_ltp = ?, exit_price = ?, exit_charges = ?,
                    unrealized_pnl = 0.0, realized_pnl = ?, net_pnl = ?,
                    exit_reason = ?, status = 'CLOSED',
                    closed_at_ist = ?, closed_at_ms = ?
                WHERE id = ?
                """,
                (
                    float(exit_price),
                    float(exit_price),
                    float(exit_charges),
                    float(realized_pnl),
                    float(net_pnl),
                    exit_reason.value,
                    ts_ist,
                    ts_ms,
                    position_id,
                ),
            )
            conn.execute(
                """
                INSERT INTO paper_orders (
                    symbol, exchange, side, qty, fill_price, charges, position_id, action, notes,
                    executed_at_ist, executed_at_ms, source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'CLOSE', ?, ?, ?, ?)
                """,
                (
                    str(row["symbol"]),
                    str(row["exchange"]),
                    order_side,
                    int(row["qty"]),
                    float(exit_price),
                    float(exit_charges),
                    position_id,
                    exit_reason.value,
                    ts_ist,
                    ts_ms,
                    source.value,
                ),
            )
            conn.commit()
            updated = conn.execute(
                "SELECT * FROM paper_positions WHERE id = ?", (position_id,)
            ).fetchone()
            return self._row_to_paper_position(updated) if updated else None

    def list_paper_orders(self, limit: int = 200) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 1000))
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                "SELECT * FROM paper_orders ORDER BY executed_at_ms DESC, id DESC LIMIT ?",
                (safe_limit,),
            ).fetchall()
            return [dict(r) for r in rows]

    # ------------------------------------------------------------------
    # App Settings & KV Persistence
    # ------------------------------------------------------------------
    def get_kv(self, key: str, default: Any = None) -> Any:
        with self._lock:
            conn = self._connect()
            row = conn.execute(
                "SELECT value_json FROM app_settings WHERE key = ?", (key,)
            ).fetchone()
            if not row:
                return default
            return json.loads(str(row["value_json"]))

    def set_kv(self, key: str, value: Any) -> None:
        now_ms = utc_ms_now()
        encoded = json.dumps(value, allow_nan=False)
        with self._lock:
            conn = self._connect()
            conn.execute(
                """
                INSERT INTO app_settings (key, value_json, updated_at_ms)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    value_json = excluded.value_json,
                    updated_at_ms = excluded.updated_at_ms
                """,
                (key, encoded, now_ms),
            )
            conn.commit()

    def get_settings(self) -> AppSettings:
        data = self.get_kv("app_settings")
        if isinstance(data, dict):
            try:
                return AppSettings(**data)
            except Exception:
                pass
        return AppSettings()

    def save_settings(self, settings: AppSettings) -> AppSettings:
        self.set_kv("app_settings", settings.model_dump(mode="json"))
        return settings

    # ------------------------------------------------------------------
    # Dynamic Security Master (2,669+ ISIN-deduped NSE/BSE Equities)
    # ------------------------------------------------------------------
    def upsert_security_master(self, rows: list[dict[str, Any]]) -> int:
        if not rows:
            return 0
        now_ms = utc_ms_now()
        with self._lock:
            conn = self._connect()
            conn.executemany(
                """
                INSERT INTO security_master (
                    isin, symbol, bse_code, company_name, exchange, series,
                    series_class, lot_size, sector, is_fno, intraday_eligible,
                    trading_status, updated_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(isin) DO UPDATE SET
                    symbol = excluded.symbol,
                    bse_code = COALESCE(excluded.bse_code, security_master.bse_code),
                    company_name = excluded.company_name,
                    series = excluded.series,
                    series_class = excluded.series_class,
                    lot_size = excluded.lot_size,
                    sector = CASE WHEN excluded.sector != 'NSE Equity' THEN excluded.sector ELSE security_master.sector END,
                    is_fno = excluded.is_fno,
                    intraday_eligible = excluded.intraday_eligible,
                    trading_status = excluded.trading_status,
                    updated_at_ms = excluded.updated_at_ms
                """,
                [
                    (
                        str(r.get("isin") or f"SYM:{r['symbol']}"),
                        str(r["symbol"]).upper(),
                        r.get("bse_code"),
                        str(r.get("company_name") or r["symbol"]),
                        str(r.get("exchange") or "NSE"),
                        str(r.get("series") or "EQ"),
                        str(r.get("series_class") or "EQ"),
                        int(r.get("lot_size") or 1),
                        str(r.get("sector") or "NSE Equity"),
                        1 if r.get("is_fno") else 0,
                        1 if r.get("intraday_eligible", True) else 0,
                        str(r.get("trading_status") or "ACTIVE"),
                        now_ms,
                    )
                    for r in rows
                    if r.get("symbol")
                ],
            )
            conn.commit()
        return len(rows)

    def get_security_master_counts(self) -> dict[str, int]:
        with self._lock:
            conn = self._connect()
            total = int(conn.execute("SELECT COUNT(*) FROM security_master").fetchone()[0])
            eq = int(conn.execute("SELECT COUNT(*) FROM security_master WHERE series_class = 'EQ'").fetchone()[0])
            be = int(conn.execute("SELECT COUNT(*) FROM security_master WHERE series_class = 'BE'").fetchone()[0])
            sme = int(conn.execute("SELECT COUNT(*) FROM security_master WHERE series_class = 'SME'").fetchone()[0])
            fno = int(conn.execute("SELECT COUNT(*) FROM security_master WHERE is_fno = 1").fetchone()[0])
            return {"total": total, "eq": eq, "be": be, "sme": sme, "fno": fno, "other": max(0, total - eq - be - sme)}

    def search_security_master(
        self, q: str = "", series: str = "ALL", limit: int = 100
    ) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 3000))
        ql = f"%{q.strip().lower()}%"
        sf = series.strip().upper()
        sql = """
            SELECT isin, symbol, bse_code, company_name, exchange, series,
                   series_class, lot_size, sector, is_fno, intraday_eligible,
                   trading_status, updated_at_ms
            FROM security_master
            WHERE (? = 'ALL' OR series_class = ?)
              AND (? = '%%'
                   OR LOWER(symbol) LIKE ?
                   OR LOWER(company_name) LIKE ?
                   OR LOWER(isin) LIKE ?
                   OR LOWER(COALESCE(bse_code, '')) LIKE ?)
            ORDER BY is_fno DESC, intraday_eligible DESC, symbol ASC
            LIMIT ?
        """
        with self._lock:
            conn = self._connect()
            rows = conn.execute(sql, (sf, sf, ql, ql, ql, ql, ql, safe_limit)).fetchall()
            out: list[dict[str, Any]] = []
            for r in rows:
                d = dict(r)
                d["is_fno"] = bool(d["is_fno"])
                d["intraday_eligible"] = bool(d["intraday_eligible"])
                out.append(d)
            return out

    def get_security_by_symbol(self, symbol: str) -> Optional[dict[str, Any]]:
        canon, _ = config.resolve_symbol_alias(symbol)
        with self._lock:
            conn = self._connect()
            row = conn.execute(
                "SELECT * FROM security_master WHERE UPPER(symbol) = ? LIMIT 1",
                (canon,),
            ).fetchone()
            if not row:
                return None
            d = dict(row)
            d["is_fno"] = bool(d["is_fno"])
            d["intraday_eligible"] = bool(d["intraday_eligible"])
            return d

    # ------------------------------------------------------------------
    # AI Prediction Journal & Self-Learning Calibration Metrics
    # ------------------------------------------------------------------
    def insert_ai_prediction(self, rec: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            conn.execute(
                """
                INSERT OR REPLACE INTO ai_predictions (
                    id, symbol, exchange, horizon, horizon_bars, model_version,
                    action, p_bull, p_bear, p_side, entry_price, target_price,
                    stop_loss, outcome, resolved_price, pnl_pct, created_at_ms,
                    expires_at_ms, resolved_at_ms, source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    str(rec["id"]),
                    str(rec["symbol"]).upper(),
                    str(rec.get("exchange") or "NSE"),
                    str(rec.get("horizon") or "15m"),
                    int(rec.get("horizon_bars") or 3),
                    str(rec.get("model_version") or "unknown"),
                    str(rec["action"]),
                    float(rec["p_bull"]),
                    float(rec["p_bear"]),
                    float(rec["p_side"]),
                    float(rec["entry_price"]),
                    float(rec["target_price"]),
                    float(rec["stop_loss"]),
                    str(rec.get("outcome") or "PENDING"),
                    rec.get("resolved_price"),
                    rec.get("pnl_pct"),
                    int(rec["created_at_ms"]),
                    int(rec["expires_at_ms"]),
                    rec.get("resolved_at_ms"),
                    str(rec.get("source") or "BACKEND_ML"),
                ),
            )
            conn.commit()
        return rec

    def list_ai_predictions(self, limit: int = 100) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 500))
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                "SELECT * FROM ai_predictions ORDER BY created_at_ms DESC LIMIT ?",
                (safe_limit,),
            ).fetchall()
            return [dict(r) for r in rows]

    def resolve_pending_ai_predictions(self, prices: dict[str, float]) -> int:
        now_ms = utc_ms_now()
        resolved_count = 0
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                "SELECT * FROM ai_predictions WHERE outcome = 'PENDING'"
            ).fetchall()
            for r in rows:
                sym = str(r["symbol"]).upper()
                ex = str(r["exchange"]).upper()
                ltp = prices.get(f"{ex}:{sym}") or prices.get(sym)
                if ltp is None or ltp <= 0:
                    continue
                entry = float(r["entry_price"])
                tp = float(r["target_price"])
                sl = float(r["stop_loss"])
                action = str(r["action"])
                exp_ms = int(r["expires_at_ms"])
                outcome: Optional[str] = None
                pnl_pct: Optional[float] = None
                if action == "BUY":
                    if ltp <= sl:
                        outcome = "STOPPED_OUT"
                    elif ltp >= tp:
                        outcome = "TARGET_HIT"
                    elif now_ms >= exp_ms:
                        outcome = "EXPIRED_RIGHT" if ltp >= entry else "EXPIRED_WRONG"
                    if outcome:
                        pnl_pct = round(((ltp - entry) / max(0.01, entry)) * 100.0, 2)
                elif action == "SELL":
                    if ltp >= sl:
                        outcome = "STOPPED_OUT"
                    elif ltp <= tp:
                        outcome = "TARGET_HIT"
                    elif now_ms >= exp_ms:
                        outcome = "EXPIRED_RIGHT" if ltp <= entry else "EXPIRED_WRONG"
                    if outcome:
                        pnl_pct = round(((entry - ltp) / max(0.01, entry)) * 100.0, 2)
                elif now_ms >= exp_ms:
                    move_pct = abs((ltp - entry) / max(0.01, entry)) * 100.0
                    outcome = "EXPIRED_RIGHT" if move_pct < 0.35 else "EXPIRED_WRONG"
                    pnl_pct = round(((ltp - entry) / max(0.01, entry)) * 100.0, 2)

                if outcome:
                    conn.execute(
                        """
                        UPDATE ai_predictions
                        SET outcome = ?, resolved_price = ?, pnl_pct = ?, resolved_at_ms = ?
                        WHERE id = ?
                        """,
                        (outcome, float(ltp), pnl_pct, now_ms, str(r["id"])),
                    )
                    resolved_count += 1
            if resolved_count > 0:
                conn.commit()
        return resolved_count

    def summarize_ai_predictions(self) -> dict[str, Any]:
        records = self.list_ai_predictions(limit=500)
        resolved = [r for r in records if r["outcome"] != "PENDING"]
        wins = [r for r in resolved if r["outcome"] in ("TARGET_HIT", "EXPIRED_RIGHT")]
        buys = [r for r in resolved if r["action"] == "BUY"]
        buy_wins = [r for r in buys if r["outcome"] in ("TARGET_HIT", "EXPIRED_RIGHT")]
        sells = [r for r in resolved if r["action"] == "SELL"]
        sell_wins = [r for r in sells if r["outcome"] in ("TARGET_HIT", "EXPIRED_RIGHT")]

        brier_sum = 0.0
        gross_win = 0.0
        gross_loss = 0.0
        for r in resolved:
            p_b = float(r["p_bull"]) / 100.0
            p_s = float(r["p_bear"]) / 100.0
            p_n = float(r["p_side"]) / 100.0
            entry = float(r["entry_price"])
            res_p = float(r["resolved_price"]) if r["resolved_price"] is not None else entry
            signed = ((res_p - entry) / max(0.01, entry)) * 100.0
            y_b = 1.0 if signed > 0.15 else 0.0
            y_s = 1.0 if signed < -0.15 else 0.0
            y_n = 1.0 if (y_b == 0.0 and y_s == 0.0) else 0.0
            brier_sum += (p_b - y_b) ** 2 + (p_s - y_s) ** 2 + (p_n - y_n) ** 2
            pnl = float(r["pnl_pct"] or 0.0)
            if r["action"] in ("BUY", "SELL"):
                if pnl >= 0:
                    gross_win += pnl
                else:
                    gross_loss += abs(pnl)

        dir_trades = buys + sells
        expectancy = (
            round(sum(float(r["pnl_pct"] or 0.0) for r in dir_trades) / len(dir_trades), 3)
            if dir_trades
            else None
        )
        return {
            "total": len(records),
            "pending": len(records) - len(resolved),
            "resolved": len(resolved),
            "wins": len(wins),
            "losses": len(resolved) - len(wins),
            "directional_accuracy_pct": round((len(wins) / len(resolved)) * 100.0, 1) if resolved else None,
            "buy_precision_pct": round((len(buy_wins) / len(buys)) * 100.0, 1) if buys else None,
            "sell_precision_pct": round((len(sell_wins) / len(sells)) * 100.0, 1) if sells else None,
            "avg_brier_score": round(brier_sum / len(resolved), 3) if resolved else None,
            "profit_factor": round(gross_win / gross_loss, 2) if gross_loss > 0 else None,
            "expectancy_pct": expectancy,
        }

