from __future__ import annotations

import pathlib
import re
import unittest


SOURCE = pathlib.Path(__file__).with_name("MarketLensExecutionEA.mq5")
PUBLISHER = pathlib.Path(__file__).with_name("Publish-MarketLensExecutionEA.ps1")
GATEWAY = pathlib.Path(__file__).parents[2] / "execution/crates/execution-gateway/src/main.rs"


class ManagedEaBootstrapContractTests(unittest.TestCase):
    def test_release_version_distinguishes_named_pipe_capable_ea(self) -> None:
        source = SOURCE.read_text(encoding="utf-8")

        self.assertIn('#property version   "1.28"', source)
        self.assertIn('const string EA_VERSION = "1.28";', source)

    def test_ea_reads_a_one_time_pairing_token_from_a_named_pipe(self) -> None:
        source = SOURCE.read_text(encoding="utf-8")

        self.assertIn('input string BootstrapPipe', source)
        self.assertIn('LoadManagedBootstrapToken', source)
        self.assertIn('string pipe_path = "\\\\\\\\.\\\\pipe\\\\" + BootstrapPipe;', source)
        # Measured in MT5 build 6333: a pipe opened in text mode returns an empty string.
        self.assertIn('FileOpen(pipe_path, FILE_READ|FILE_BIN)', source)
        self.assertIn('FileReadArray(handle, bytes, 0, available)', source)
        self.assertIn('g_pairing_token', source)
        self.assertNotIn('PairingToken + "\\t"', source)

    def test_managed_bootstrap_is_bound_to_slot_pid_and_gateway_origin(self) -> None:
        source = SOURCE.read_text(encoding="utf-8")

        self.assertIn('g_managed_slot_id', source)
        self.assertIn('g_managed_terminal_pid', source)
        self.assertIn('g_managed_gateway_origin', source)
        self.assertIn('JsonString(envelope, "slotId"', source)
        self.assertIn('JsonNumber(envelope, "terminalPid"', source)
        self.assertIn('JsonString(envelope, "gatewayOrigin"', source)
        self.assertIn('g_managed_gateway_origin != NormalizedGatewayOrigin()', source)
        self.assertIn('\\"runtimeBinding\\":{', source)
        self.assertIn(
            '\\"slotId\\":\\"%s\\",\\"terminalPid\\":%I64d,'
            '\\"gatewayOrigin\\":\\"%s\\"',
            source,
        )

    def test_every_symbol_has_a_price_the_gateway_still_accepts(self) -> None:
        source = SOURCE.read_text(encoding="utf-8")
        gateway = GATEWAY.read_text(encoding="utf-8")

        def number(pattern: str, text: str) -> int:
            match = re.search(pattern, text)
            assert match is not None, pattern
            return int(match.group(1))

        batch = number(r"MAX_INSTRUMENTS_PER_BATCH = (\d+);", source)
        cycle_ms = number(r"INSTRUMENT_CYCLE_MS = (\d+);", source)
        symbols = number(r"MAX_MANAGED_SYMBOLS = (\d+);", source)
        poll_ms = number(r"PollIntervalMs\s+= (\d+);", source)
        quote_age_s = number(r"MAX_QUOTE_AGE: Duration = Duration::from_secs\((\d+)\)", gateway)

        self.assertLessEqual(batch, number(r"batch\.instruments\.len\(\) > (\d+)", gateway))
        self.assertLessEqual(cycle_ms + 2 * poll_ms, quote_age_s * 1000)
        # One batch per timer event, so the batches of a cycle must fit into it.
        self.assertLess(symbols / batch * poll_ms, cycle_ms)

    def test_only_a_managed_mt5_gets_symbols_added_to_its_market_watch(self) -> None:
        source = SOURCE.read_text(encoding="utf-8")

        self.assertEqual(2, source.count("ShowTradableSymbols()"))
        self.assertIn('if(BootstrapPipe != "")\n         ShowTradableSymbols();', source)

    def test_a_refused_order_says_what_mt5_said(self) -> None:
        source = SOURCE.read_text(encoding="utf-8")

        self.assertEqual(2, source.count('RefusalText("Not sent", check_error, check.comment)'))
        self.assertNotIn("OrderCheck failed", source)
        self.assertNotIn("OrderSend failed", source)

    def test_managed_bootstrap_does_not_add_a_secret_file_or_shell_boundary(self) -> None:
        source = SOURCE.read_text(encoding="utf-8")

        forbidden = [
            "ShellExecute",
            "WinExec",
            "cmd.exe",
            "powershell",
            "TerminalInfoString(TERMINAL_COMMONDATA_PATH)",
            "FILE_COMMON",
            "bootstrap.ini",
            "bootstrap.set",
        ]
        for value in forbidden:
            self.assertNotIn(value, source)

    def test_publisher_cannot_accept_a_stale_binary_and_records_toolchain(self) -> None:
        publisher = PUBLISHER.read_text(encoding="utf-8")

        remove_binary = publisher.index(
            "Remove-Item -LiteralPath $compiledPath -Force -ErrorAction SilentlyContinue"
        )
        compile_process = publisher.index("Start-Process -FilePath $metaEditor")
        self.assertLess(remove_binary, compile_process)
        self.assertIn("eaVersion = $eaVersion", publisher)
        self.assertIn("compilerVersion = $compilerVersion", publisher)
        self.assertIn("$manifest.eaVersion -cne $sourceVersion", publisher)
        self.assertIn("[string]::IsNullOrWhiteSpace($manifest.compilerVersion)", publisher)
        self.assertIn("Get-AuthenticodeSignature -LiteralPath $metaEditor", publisher)
        self.assertIn('$compilerSignature.Status -ne "Valid"', publisher)
        self.assertIn("CN=MetaQuotes Ltd.", publisher)


if __name__ == "__main__":
    unittest.main()
