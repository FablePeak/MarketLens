from __future__ import annotations

import ast
import inspect
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from . import phase1_adapter
from .test_phase4_snapshots import deal, history_order, position


class MT5Stub:
    ACCOUNT_TRADE_MODE_DEMO = 0
    ACCOUNT_TRADE_MODE_CONTEST = 1
    ACCOUNT_TRADE_MODE_REAL = 2

    def __init__(self, *, observed_terminal_path: str | None = None, symbol: str = "EURUSD") -> None:
        self.symbol = symbol
        self.shutdown_calls = 0
        self.observed_terminal_path = observed_terminal_path

    def initialize(
        self,
        path: str,
        *,
        login: int,
        password: str,
        server: str,
        timeout: int,
        portable: bool,
    ) -> bool:
        self.initialize_args = (path, login, password, server, timeout, portable)
        return True

    def login(self, login: int, *, password: str, server: str, timeout: int) -> bool:
        self.login_args = (login, password, server, timeout)
        return True

    def account_info(self):
        return SimpleNamespace(
            login=12345678,
            server="FTMO-Demo",
            trade_mode=0,
            trade_allowed=True,
            trade_expert=True,
            margin_mode=2,
            currency="USD",
            leverage=100,
            balance=10_000.0,
            equity=10_010.0,
            margin=100.0,
            margin_free=9_910.0,
            margin_level=10_010.0,
        )

    def terminal_info(self):
        return SimpleNamespace(
            connected=True,
            path=self.observed_terminal_path or getattr(self, "initialize_args", [None])[0],
        )

    def positions_get(self):
        return ()

    def orders_get(self):
        return ()

    def history_orders_get(self, _start, _end):
        return ()

    def history_deals_get(self, _start, _end):
        return ()

    def symbols_total(self) -> int:
        return len(self.symbols_get())

    def symbols_get(self):
        return (SimpleNamespace(name=self.symbol, visible=True),)

    def symbol_info_tick(self, symbol: str):
        return SimpleNamespace(bid=1.0, ask=1.1) if symbol == self.symbol else None

    def symbol_info(self, symbol: str):
        if symbol != self.symbol:
            return None
        return SimpleNamespace(
            digits=5,
            point=0.00001,
            trade_mode=4,
            order_mode=127,
            filling_mode=3,
            volume_min=0.01,
            volume_max=50.0,
            volume_step=0.01,
            trade_stops_level=0,
            trade_freeze_level=0,
            trade_contract_size=100000.0,
            currency_base="EUR",
            currency_profit="USD",
            currency_margin="EUR",
        )

    def last_error(self):
        return (1, "Success")

    def shutdown(self) -> None:
        self.shutdown_calls += 1


class Phase1AdapterTests(unittest.TestCase):
    def setUp(self) -> None:
        poll = mock.patch.object(phase1_adapter, "SYMBOL_LIST_POLL_SECONDS", 0)
        poll.start()
        self.addCleanup(poll.stop)
        self.temp_dir = tempfile.TemporaryDirectory()
        self.bootstrap = {
            "protocol_version": 1,
            "worker_id": "worker-01",
            "account_id": "account-a",
            "lease_generation": 7,
            "ipc_key_hex": "07" * 32,
            "terminal_path": str(Path(self.temp_dir.name) / "terminal64.exe"),
            "login": "12345678",
            "password": "sensitive-test-password",
            "server": "FTMO-Demo",
            "symbol": "EURUSD",
            "timeout_ms": 60_000,
        }

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_snapshot_is_complete_and_contains_no_credentials(self) -> None:
        cfg = phase1_adapter.validate_bootstrap(dict(self.bootstrap))
        stub = MT5Stub()
        result = phase1_adapter.initialize_and_snapshot(stub, cfg)
        serialized = json.dumps(result)
        self.assertEqual("demo", result["mode"])
        self.assertTrue(result["login_matches"])
        self.assertTrue(result["server_matches"])
        self.assertTrue(result["terminal_path_matches"])
        self.assertIn("symbol_specification", result)
        self.assertNotIn(self.bootstrap["login"], serialized)
        self.assertNotIn(self.bootstrap["password"], serialized)
        self.assertNotIn(self.bootstrap["server"], serialized)
        self.assertEqual(
            (
                self.bootstrap["terminal_path"],
                int(self.bootstrap["login"]),
                self.bootstrap["password"],
                self.bootstrap["server"],
                60_000,
                False,
            ),
            stub.initialize_args,
        )

    def test_wrong_observed_terminal_path_fails_closed_without_leaking_it(self) -> None:
        cfg = phase1_adapter.validate_bootstrap(dict(self.bootstrap))
        wrong_path = str(Path(self.temp_dir.name) / "other" / "terminal64.exe")
        stub = MT5Stub(observed_terminal_path=wrong_path)

        with self.assertRaisesRegex(RuntimeError, "^MT5_TERMINAL_PATH_MISMATCH$") as caught:
            phase1_adapter.initialize_and_snapshot(stub, cfg)

        self.assertNotIn(wrong_path, str(caught.exception))
        self.assertNotIn(self.bootstrap["password"], str(caught.exception))

    def test_timeout_defaults_to_sixty_seconds_and_is_strictly_bounded(self) -> None:
        defaulted = dict(self.bootstrap)
        defaulted.pop("timeout_ms")
        self.assertEqual(60_000, phase1_adapter.validate_bootstrap(defaulted)["timeout_ms"])

        self.assertEqual(
            60_000,
            phase1_adapter.validate_bootstrap(dict(self.bootstrap))["timeout_ms"],
        )
        invalid = dict(self.bootstrap)
        invalid["timeout_ms"] = 60_001
        with self.assertRaises(phase1_adapter.AdapterInputError):
            phase1_adapter.validate_bootstrap(invalid)

    def test_managed_terminal_profile_launch_contains_no_broker_credentials(self) -> None:
        managed = dict(self.bootstrap)
        managed["terminal_profile"] = "MarketLens-slot-01"
        cfg = phase1_adapter.validate_bootstrap(managed)
        with mock.patch.object(phase1_adapter.subprocess, "Popen") as popen:
            phase1_adapter.launch_terminal_profile(cfg)

        arguments = popen.call_args.args[0]
        self.assertEqual(
            [self.bootstrap["terminal_path"], "/profile:MarketLens-slot-01"],
            arguments,
        )
        serialized = json.dumps(popen.call_args.args)
        self.assertNotIn(self.bootstrap["login"], serialized)
        self.assertNotIn(self.bootstrap["password"], serialized)
        self.assertNotIn(self.bootstrap["server"], serialized)

    def test_initialize_failure_is_bounded_to_safe_error_classes(self) -> None:
        cfg = phase1_adapter.validate_bootstrap(dict(self.bootstrap))
        cases = (
            (
                (-10003, "IPC initialize failed, Process create failed C:/private/path"),
                "MT5_PROCESS_CREATE_FAILED",
            ),
            (
                (-10003, "IPC initialize failed, Pipe server didn't answer in 60 sec"),
                "MT5_PIPE_SERVER_TIMEOUT",
            ),
            ((-10003, "internal IPC initialization fail"), "MT5_IPC_INITIALIZE_FAILED"),
            ((-10005, "internal timeout"), "MT5_IPC_TIMEOUT"),
            ((-6, "Terminal: Authorization failed"), "MT5_LOGIN_FAILED"),
        )
        for last_error, expected in cases:
            with self.subTest(expected=expected):
                stub = MT5Stub()
                stub.initialize = mock.Mock(return_value=False)
                stub.last_error = mock.Mock(return_value=last_error)
                with self.assertRaisesRegex(RuntimeError, f"^{expected}$"):
                    phase1_adapter.initialize_and_snapshot(stub, cfg)

    def _managed_config(self) -> tuple[dict, Path]:
        charts = Path(self.temp_dir.name).resolve() / "MQL5" / "Profiles" / "Charts"
        chart = charts / "MarketLens-slot-01" / "chart01.chr"
        chart.parent.mkdir(parents=True)
        chart.write_bytes(b"<chart>\r\nid=1\r\nsymbol=EURUSD\r\n<expert>\r\nname=symbol=kept\r\n</expert>\r\n</chart>\r\n")
        managed = dict(
            self.bootstrap, terminal_profile="MarketLens-slot-01", terminal_chart_path=str(chart)
        )
        return phase1_adapter.validate_bootstrap(managed), chart

    def _log_in_with(self, stub: MT5Stub, cfg: dict) -> tuple[dict, list[str]]:
        """Logs in with a stand-in for MT5's processes; returns what happened to them, in order."""
        events: list[str] = []
        pipes = {"MT5.Terminal.MARKET-DATA"}

        def start(_cfg):
            events.append("start")
            process = mock.Mock(pid=len(events))
            process.poll.return_value = None
            pipes.add("MT5.Terminal.SLOT")
            return process

        def close(_process):
            events.append("close")
            pipes.discard("MT5.Terminal.SLOT")

        initialize = stub.initialize

        def initialize_running(*args, **kwargs):
            self.assertIn("MT5.Terminal.SLOT", pipes, "MT5 cannot be called yet")
            events.append("log in")
            return initialize(*args, **kwargs)

        stub.initialize = initialize_running
        with (
            mock.patch.object(phase1_adapter, "launch_terminal_profile", side_effect=start),
            mock.patch.object(phase1_adapter, "_close_terminal", side_effect=close),
            mock.patch.object(phase1_adapter, "_terminal_pipes", side_effect=lambda: set(pipes)),
        ):
            return phase1_adapter.initialize_and_snapshot(stub, cfg), events

    def test_the_login_waits_until_the_started_terminal_can_be_called(self) -> None:
        cfg, _chart = self._managed_config()
        process = mock.Mock()
        process.poll.return_value = None
        other = {"MT5.Terminal.MARKET-DATA"}
        seen = mock.Mock(side_effect=[other, other, other, other | {"MT5.Terminal.SLOT"}])
        with (
            mock.patch.object(phase1_adapter, "launch_terminal_profile", return_value=process),
            mock.patch.object(phase1_adapter, "_terminal_pipes", seen),
            mock.patch.object(phase1_adapter.time, "sleep"),
        ):
            self.assertIs(process, phase1_adapter._start_terminal(cfg))
        self.assertEqual(4, seen.call_count)

    def test_a_broker_with_plain_names_needs_one_start(self) -> None:
        cfg, chart = self._managed_config()
        before = chart.read_bytes()
        result, events = self._log_in_with(MT5Stub(), cfg)
        self.assertEqual(["start", "log in"], events)
        self.assertEqual("EURUSD", result["symbol_specification"]["symbol"])
        self.assertEqual(before, chart.read_bytes())

    def test_the_ea_starts_again_on_the_name_the_broker_gives_the_symbol(self) -> None:
        cfg, chart = self._managed_config()
        chart.with_name("chart02.chr").write_text("opened by MT5")
        update = Path(self.temp_dir.name) / "liveupdate" / "mt5.exe"
        update.parent.mkdir()
        update.write_text("downloaded meanwhile")

        result, events = self._log_in_with(MT5Stub(symbol="EURUSDm"), cfg)

        self.assertEqual(["start", "log in", "close", "start", "log in"], events)
        self.assertEqual("EURUSDm", result["symbol_specification"]["symbol"])
        self.assertEqual([chart], list(chart.parent.glob("*.chr")))
        self.assertIn(b"\r\nsymbol=EURUSDm\r\n<expert>\r\nname=symbol=kept\r\n", chart.read_bytes())
        self.assertFalse(update.parent.exists())

    def test_the_brokers_name_of_a_symbol_is_found(self) -> None:
        def symbol(name: str, *, trade_mode: int = 4, visible: bool = False):
            return SimpleNamespace(name=name, trade_mode=trade_mode, visible=visible)

        cases = (
            (("GBPUSD", "EURUSD", "EURUSD.pro"), "EURUSD"),
            (("EURUSDm", "XEURUSD"), "EURUSDm"),
            (("EURUSD.long", "EURUSD.c"), "EURUSD.c"),
            (("FX.EURUSD",), "FX.EURUSD"),
        )
        for names, expected in cases:
            with self.subTest(names=names):
                symbols = tuple(symbol(name) for name in names)
                self.assertEqual(expected, phase1_adapter._broker_symbol(MT5Stub(), symbols, "EURUSD"))
        closed = (symbol("EURUSD", trade_mode=0), symbol("EURUSD.r"))
        self.assertEqual("EURUSD.r", phase1_adapter._broker_symbol(MT5Stub(), closed, "EURUSD"))
        crypto = (symbol("ETHUSD"), symbol("BTCUSD", visible=True))
        self.assertEqual(
            "BTCUSD", phase1_adapter._broker_symbol(MT5Stub(symbol="BTCUSD"), crypto, "EURUSD")
        )

    def test_the_symbol_list_is_read_when_it_has_arrived(self) -> None:
        stub = MT5Stub()
        stub.symbols_total = mock.Mock(side_effect=[0, 40, 900, 900, 900])
        self.assertEqual(1, len(phase1_adapter._broker_symbols(stub)))
        self.assertEqual(5, stub.symbols_total.call_count)

    def test_the_chart_path_must_be_the_chart_of_the_profile(self) -> None:
        _cfg, chart = self._managed_config()
        managed = dict(self.bootstrap, terminal_profile="MarketLens-slot-01")
        for path in (str(chart.with_name("other.chr")), "chart01.chr", str(chart.parents[1] / "chart01.chr")):
            with self.subTest(path=path), self.assertRaises(phase1_adapter.AdapterInputError):
                phase1_adapter.validate_bootstrap(dict(managed, terminal_chart_path=path))
        with self.assertRaises(phase1_adapter.AdapterInputError):
            phase1_adapter.validate_bootstrap(dict(self.bootstrap, terminal_chart_path=str(chart)))

    def test_authenticated_command_rejects_tamper_replay_and_expiry(self) -> None:
        cfg = phase1_adapter.validate_bootstrap(dict(self.bootstrap))
        frame = phase1_adapter.sign_frame(
            cfg,
            sequence=1,
            kind="agent_heartbeat",
            payload={},
            now_ms=1_000,
            ttl_ms=1_000,
        )
        command, sequence = phase1_adapter.verify_command_frame(
            cfg, json.dumps(frame), last_sequence=0, now_ms=1_500
        )
        self.assertEqual("agent_heartbeat", command["kind"])
        with self.assertRaises(phase1_adapter.AdapterInputError):
            phase1_adapter.verify_command_frame(
                cfg, json.dumps(frame), last_sequence=sequence, now_ms=1_500
            )
        tampered = dict(frame)
        tampered["payload_json"] = '{"unsafe":true}'
        with self.assertRaises(phase1_adapter.AdapterInputError):
            phase1_adapter.verify_command_frame(
                cfg, json.dumps(tampered), last_sequence=0, now_ms=1_500
            )
        with self.assertRaises(phase1_adapter.AdapterInputError):
            phase1_adapter.verify_command_frame(
                cfg, json.dumps(frame), last_sequence=0, now_ms=3_000
            )

    def test_main_runs_snapshot_heartbeat_and_graceful_stop(self) -> None:
        signing_cfg = phase1_adapter.validate_bootstrap(dict(self.bootstrap))
        heartbeat = phase1_adapter.sign_frame(
            signing_cfg,
            sequence=1,
            kind="agent_heartbeat",
            payload={},
        )
        stop = phase1_adapter.sign_frame(
            signing_cfg,
            sequence=2,
            kind="stop_account",
            payload={},
        )
        stdin = io.StringIO(
            "\n".join(
                [
                    json.dumps(self.bootstrap),
                    json.dumps(heartbeat),
                    json.dumps(stop),
                    "",
                ]
            )
        )
        stdout = io.StringIO()
        stderr = io.StringIO()
        stub = MT5Stub()
        with (
            mock.patch.object(sys, "stdin", stdin),
            mock.patch.object(sys, "stdout", stdout),
            mock.patch.object(sys, "stderr", stderr),
            mock.patch.dict(sys.modules, {"MetaTrader5": stub}),
        ):
            exit_code = phase1_adapter.main()

        self.assertEqual(0, exit_code)
        frames = [json.loads(line) for line in stdout.getvalue().splitlines()]
        self.assertEqual(
            ["account_snapshot", "agent_heartbeat", "account_runtime_status"],
            [frame["kind"] for frame in frames],
        )
        output = stdout.getvalue() + stderr.getvalue()
        for secret in (
            self.bootstrap["login"],
            self.bootstrap["password"],
            self.bootstrap["server"],
            self.bootstrap["ipc_key_hex"],
        ):
            self.assertNotIn(secret, output)
        self.assertEqual(1, stub.shutdown_calls)

    def test_authenticated_phase4_snapshot_and_history_commands_run_on_owner_thread(self) -> None:
        signing_cfg = phase1_adapter.validate_bootstrap(dict(self.bootstrap))
        snapshot = phase1_adapter.sign_frame(
            signing_cfg,
            sequence=1,
            kind="snapshot_sync",
            payload={"symbols": []},
        )
        history = phase1_adapter.sign_frame(
            signing_cfg,
            sequence=2,
            kind="history_sync",
            payload={"from_ms": 1_700_000_000_000, "to_ms": 1_700_086_400_000},
        )
        stop = phase1_adapter.sign_frame(
            signing_cfg,
            sequence=3,
            kind="stop_account",
            payload={},
        )
        stdin = io.StringIO(
            "\n".join(
                [
                    json.dumps(self.bootstrap),
                    json.dumps(snapshot),
                    json.dumps(history),
                    json.dumps(stop),
                    "",
                ]
            )
        )
        stdout = io.StringIO()
        stderr = io.StringIO()
        stub = MT5Stub()
        with (
            mock.patch.object(sys, "stdin", stdin),
            mock.patch.object(sys, "stdout", stdout),
            mock.patch.object(sys, "stderr", stderr),
            mock.patch.dict(sys.modules, {"MetaTrader5": stub}),
        ):
            exit_code = phase1_adapter.main()

        self.assertEqual(0, exit_code)
        frames = [json.loads(line) for line in stdout.getvalue().splitlines()]
        self.assertEqual(
            ["account_snapshot", "snapshot_sync", "history_sync", "account_runtime_status"],
            [frame["kind"] for frame in frames],
        )
        snapshot_payload = json.loads(frames[1]["payload_json"])
        history_payload = json.loads(frames[2]["payload_json"])
        self.assertEqual(
            {"account", "positions", "pending_orders", "instruments"},
            set(snapshot_payload),
        )
        self.assertTrue(all(value["result"] == "complete" for value in snapshot_payload.values()))
        self.assertEqual("complete", history_payload["orders_history"]["result"])
        self.assertEqual("complete", history_payload["deals"]["result"])
        output = stdout.getvalue() + stderr.getvalue()
        for secret in (
            self.bootstrap["login"],
            self.bootstrap["password"],
            self.bootstrap["ipc_key_hex"],
        ):
            self.assertNotIn(secret, output)

    def _run_commands(self, stub: MT5Stub, commands: list[tuple[str, dict]]) -> tuple[int, list[dict]]:
        cfg = phase1_adapter.validate_bootstrap(self.bootstrap)
        lines = [json.dumps(self.bootstrap)]
        for sequence, (kind, payload) in enumerate(commands, start=1):
            lines.append(
                json.dumps(phase1_adapter.sign_frame(cfg, sequence=sequence, kind=kind, payload=payload))
            )
        stdout = io.StringIO()
        with (
            mock.patch.object(sys, "stdin", io.StringIO("\n".join([*lines, ""]))),
            mock.patch.object(sys, "stdout", stdout),
            mock.patch.dict(sys.modules, {"MetaTrader5": stub}),
        ):
            exit_code = phase1_adapter.main()
        lines = stdout.getvalue().splitlines()
        self.assertLessEqual(max(map(len, lines)), phase1_adapter.MAX_FRAME_BYTES)
        return exit_code, [json.loads(line) for line in lines]

    def test_a_long_history_is_answered_in_parts_that_fit_one_frame(self) -> None:
        start = 1_700_000_000
        stub = MT5Stub()
        orders = [history_order(ticket=index, time_setup=start + index) for index in range(1, 3_001)]
        deals = [deal(ticket=index, time=start + index) for index in range(1, 3_001)]
        stub.history_orders_get = lambda begin, end: tuple(
            row for row in orders if begin.timestamp() <= row.time_setup <= end.timestamp()
        )
        stub.history_deals_get = lambda begin, end: tuple(
            row for row in deals if begin.timestamp() <= row.time <= end.timestamp()
        )
        from_ms, to_ms = start * 1_000, (start + 3_600) * 1_000
        seen: set[str] = set()
        while from_ms < to_ms:
            exit_code, frames = self._run_commands(
                stub,
                [("history_sync", {"from_ms": from_ms, "to_ms": to_ms}), ("agent_heartbeat", {}), ("stop_account", {})],
            )
            self.assertEqual(0, exit_code)
            self.assertEqual("agent_heartbeat", frames[2]["kind"])
            page = json.loads(frames[1]["payload_json"])
            self.assertEqual("complete", page["orders_history"]["result"])
            self.assertEqual("complete", page["deals"]["result"])
            covered = page["deals"]["covered_through_ms"]
            self.assertEqual(covered, page["orders_history"]["covered_through_ms"])
            self.assertGreater(covered, from_ms)
            seen.update(row["broker_ticket"] for row in page["deals"]["deals"])
            from_ms = covered
        self.assertEqual(3_000, len(seen))

    def test_rows_that_never_fit_one_frame_are_cut_and_reported_as_partial(self) -> None:
        stub = MT5Stub()
        stub.history_orders_get = lambda _begin, _end: tuple(history_order(ticket=index) for index in range(1, 3_001))
        stub.history_deals_get = lambda _begin, _end: tuple(deal(ticket=index) for index in range(1, 3_001))
        stub.positions_get = lambda: tuple(position(ticket=index) for index in range(1, 3_001))
        exit_code, frames = self._run_commands(
            stub,
            [
                ("history_sync", {"from_ms": 1_700_000_000_000, "to_ms": 1_700_000_001_000}),
                ("snapshot_sync", {"symbols": ["EURUSD"]}),
                ("stop_account", {}),
            ],
        )
        self.assertEqual(0, exit_code)
        history, snapshot = (json.loads(frame["payload_json"]) for frame in frames[1:3])
        for family, rows in ((history["deals"], "deals"), (snapshot["positions"], "positions")):
            self.assertEqual("partial", family["result"])
            self.assertEqual("MT5_SNAPSHOT_ROW_LIMIT_EXCEEDED", family["error_code"])
            self.assertGreater(len(family[rows]), 100)
        self.assertIsNone(history["deals"]["covered_through_ms"])
        self.assertEqual("complete", snapshot["account"]["result"])
        self.assertEqual("complete", snapshot["pending_orders"]["result"])

    def test_bootstrap_fails_closed_for_partial_extra_and_control_characters(self) -> None:
        for mutate in ("missing", "extra", "control"):
            raw = dict(self.bootstrap)
            if mutate == "missing":
                raw.pop("password")
            elif mutate == "extra":
                raw["unexpected"] = True
            else:
                raw["server"] = "FTMO-Demo\nforged"
            with self.assertRaises(phase1_adapter.AdapterInputError):
                phase1_adapter.validate_bootstrap(raw)

    def test_adapter_has_no_network_or_trade_mutation_surface(self) -> None:
        tree = ast.parse(inspect.getsource(phase1_adapter))
        imported = {
            alias.name
            for node in ast.walk(tree)
            if isinstance(node, (ast.Import, ast.ImportFrom))
            for alias in node.names
        }
        called_attributes = {
            node.func.attr
            for node in ast.walk(tree)
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
        }
        self.assertNotIn("socket", imported)
        self.assertTrue({"order_send", "order_check"}.isdisjoint(called_attributes))


if __name__ == "__main__":
    unittest.main()
