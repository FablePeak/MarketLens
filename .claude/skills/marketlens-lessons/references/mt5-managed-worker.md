# Managed MT5 worker, its EA and its PowerShell setup

Measured with MT5 build 6333 and 6410 on Windows 10, 2026-12-30. A real broker login got "Ready" and its orders were filled.

### Open a named pipe from MQL5 in binary mode
- Symptom: the EA never paired. The worker wrote the token, `FileSize` was right or two bytes short, `FileReadString` returned "" with error 0.
- Cause: with `FILE_TXT` MT5 looks for a byte order mark, which eats the start of a pipe and leaves nothing readable. With `FILE_BIN` and
  `FileReadArray` all bytes arrive.
- Do: `FileOpen(pipe, FILE_READ|FILE_BIN)`, wait until `FileSize > 0`, read, `CharArrayToString(..., CP_UTF8)`. The server must take a client
  that leaves without reading as "try again": the EA comes back with its next timer event.
- Where: `MarketLensExecutionEA.mq5` `LoadManagedBootstrapToken` (1.27), `process.rs` `serve_ea_bootstrap_pipe`, `test_managed_bootstrap.py`. Added: 2026-12-30.

### On a non-blocking pipe, only ERROR_PIPE_CONNECTED means a client
- Symptom: writes failed although "connected".
- Cause: `ConnectNamedPipe` on a `PIPE_NOWAIT` pipe returns non-zero when it starts listening again, not when somebody came. A write larger
  than the pipe's buffer also writes nothing instead of waiting.
- Do: treat only `ERROR_PIPE_CONNECTED` as a client, `ERROR_NO_DATA` as "disconnect and listen", and make the buffer larger than the message.
- Where: `process.rs`, test `ea_bootstrap_waits_for_the_next_visit_of_an_ea_that_left`. Added: 2026-12-30.

### Do not let a fixture build paths with the code under test
- Symptom: all worker tests passed, but MT5 never loaded the EA: files went to `MetaQuotes\Terminal\MQL5` instead of `MetaQuotes\Terminal\<id>\MQL5`.
- Cause: the fixture made its folders with the same helper that had the wrong path.
- Do: write the expected layout out in the test, from what the real program does (`<id>` = MD5 of the upper-case UTF-16LE install path).
- Where: test `managed_ea_files_live_under_the_terminal_instance_directory`. Added: 2026-12-30.

### Pin only files MT5 does not rewrite
- Symptom: the second start of a slot was refused.
- Cause: MT5 rewrites `servers.dat`, charts and `common.ini`; the EA prefers its cached session to a new pairing.
- Do: restore the slot's chart before each start, accept a changed `terminal64.exe` only with MetaQuotes' signature, forget the EA's
  `*.session.tsv` before a start, keep `*.journal.tsv`.
- Where: `process.rs` `prepare_runtime`. Added: 2026-12-30.

### Never let an unattended MT5 install its own update
- Symptom: the worker reported `TERMINAL_PROCESS_NOT_FOUND`; MT5 was gone a second after its start.
- Cause: MT5 downloads an update about a minute after a start into `<state>\liveupdate` and installs it at the next start: it ends itself,
  and the copy that replaces it asks for administrator rights (`consent.exe`, seen in a real run). Its log then shows no "started" line. On a computer whose
  UAC agrees by itself this looks harmless.
- Do: delete `<state>\liveupdate` before each start; MT5 then starts normally. Bring a slot to a newer build by copying the program files.
- Where: `process.rs` `discard_pending_terminal_update`, `Setup-ManagedMT5.ps1` `Remove-MT5PendingUpdate`, `Copy-MT5ProgramFiles`. Added: 2026-12-30.

### A new MT5 needs chart history, time and one real WebRequest
- An EA is not initialised on a chart without history, and a copy without an account downloads none: copy `Bases\Default\History\EURUSD` and
  `Symbols` too. The first start compiles all examples (up to 70 s).
- The list of allowed WebRequest URLs is stored encoded; it cannot be written to `common.ini`. Set it in Options, then prove it with an EA that
  makes the request (error 4014 = not allowed). Saving Options also resets the algo trading switches.
- An EA compiled by a newer MetaEditor may not load in an older MT5: compare the build with `compilerVersion` in the release file.
- Where: `tools/Setup-ManagedMT5.ps1`, `tools/mt5-baremetal/MT5TerminalOptions.ps1`. Added: 2026-12-30.

### Identify a dialog before pressing anything in it
- Symptom: a script that looked for Options paged through MT5's "Open an account" wizard instead.
- Do: find the dialog by its control ids, press only Cancel in one you did not open, never "Next". Added: 2026-12-30.

### Dot-sourcing a script runs its param block in your scope
- Symptom: the production wrapper only ever made a dry run; a test's `$Root` was replaced by the script's default.
- Cause: `. .\script.ps1` assigns every parameter's default to the caller's variables of the same name (`$Execute`, `$Root`).
- Do: copy your own values to other names before the dot-source, or keep shared functions in a file without `param`.
- Where: `tools/Install-ProductionManagedWorker.ps1` (`$mustInstall`), `test_managed_setup.py`. Added: 2026-12-30.

### Set permissions with SetAccessControl, not Set-Acl
- Symptom: the first install worked, every reinstall by the same normal user failed.
- Cause: `Set-Acl` also writes the owner and audit parts, which needs a privilege on an already protected folder.
- Do: `$item.SetAccessControl($acl)` or `[IO.File]::SetAccessControl`. Added: 2026-12-30.

### Start Windows PowerShell without PowerShell 7's PSModulePath
- Symptom: `Get-AuthenticodeSignature` is "not recognized" in a child `powershell.exe`.
- Cause: the child inherits `PSModulePath` from `pwsh` and loads the wrong Security module.
- Do: remove the variable for the child (`Command::env_remove`, `ProcessStartInfo.Environment.Remove`). `Start-Process` puts it back.
- Where: `process.rs` `authenticode_publisher`. Added: 2026-12-30.

### Hash a source file without its line endings
- Symptom: `Publish-MarketLensExecutionEA.ps1 -VerifyOnly` called the published EA stale.
- Do: hash the text with LF line ends; Git may check it out with either. Added: 2026-12-30.

### %APPDATA% inside the Claude desktop app is private to the app
- Symptom: the worker said `RUNTIME_PATH_ESCAPED` in local tests only.
- Cause: new folders there really lie in `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming`.
- Do: set `$env:APPDATA` to the real place for such a test, or run it in the app's Terminal panel, which is outside; do not loosen the
  worker's check. MT5's updater fails inside the app with "The specified path does not exist". Added: 2026-12-30.

### Compare Windows accounts by security id
- Symptom: `BAREMETAL_TASK_CONTRACT_INVALID` on the first real installation; all tests with made-up task objects passed.
- Cause: `Get-ScheduledTask` returns `Principal.UserId` as `Duong`, but `Triggers[0].UserId` as `HOST\Duong`. Its `LastTaskResult` is a `UInt32`, so `[int]` throws for most failures.
- Do: `Test-MT5BareMetalSameAccountBoundary`; `[long]` for result codes; copy the shape of test objects from a real task (reading existing ones is enough).
- Where: `tools/mt5-baremetal/MT5TaskContract.ps1`, `test_baremetal_worker_install.py`. Added: 2026-12-30.

### Load a module before replacing its commands in a test
- Symptom: a test with its own `Register-ScheduledTask` function registered a real task on the developer's PC.
- Cause: the first use of another command of the module loads it, and its functions replace the ones of the test.
- Do: `Import-Module` first, define the functions after it, and stop when `(Get-Command <name>).Source` is not empty. Added: 2026-12-30.

### Start optional services after the website
- Do: in `run-backend-production.ps1` the worker comes after the API's health checks, and its failure is reported at the end. Old services are already stopped at that point, so
  an exception before the API starts takes the site down. New task settings need `-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries`. Added: 2026-12-30.

### Wait for MT5's own pipe before mt5.initialize
- Symptom: the account's MT5 ran without the EA, or two MT5s ran and the login timed out.
- Cause: `mt5.initialize(path)` starts a second MT5, without `/profile`, when the one just started has not yet opened `\\.\pipe\MT5.Terminal.<hash>` (about 2 s).
- Do: start MT5, wait for a new `MT5.Terminal.*` pipe, then call `initialize` with the same path. Test it with a server name that does not exist: no broker is contacted.
- Where: `phase1_adapter.py` `_start_terminal`, `test_phase1_adapter.py`. Added: 2026-12-30.

### MT5 reaches only servers in its servers.dat
- Symptom: `mt5.login` ends in `-10005 IPC timeout`; the journal has no line about the login or the network.
- Cause: the list of a new MT5 knows few brokers (33 KB against 666 KB of a used one). For an unknown server MT5 opens no connection and logs nothing. The file is encrypted, so it
  cannot be searched for a name; `common.ini` `[Common] Server=` tells where that MT5 logged in last.
- Do: copy the list of an MT5 that has logged in to the server, else the largest, while the slot's MT5 is closed.
- Where: `process.rs` `learn_broker_servers`. Added: 2026-12-30.

### Expect a suffix on the broker's symbols
- Symptom: with a broker that has `EURUSDm`, no snapshot and no EA: the EA's chart names a symbol that the server does not have.
- Do: resolve the plain name after the login, when the symbol list has stopped growing, and reopen MT5 with the chart on that name.
- Where: `phase1_adapter.py` `_broker_symbols`, `_reopen_on_symbol`. Added: 2026-12-30.

### Test the worker with one slot
- Symptom: every synchronization failed with `MANAGED_WORKER_ACTOR_BATCH_REQUIRED`; all tests used two slots or a fake driver.
- Cause: "more than one slot" chose the batch path, but the slot actors take only batches.
- Do: ask the driver (`takes_batches`), and test the capacity that production has.
- Where: `managed.rs`, test `a_host_with_one_slot_keeps_its_lease_during_a_login_and_then_synchronizes`. Added: 2026-12-30.

### Renew leases while a command runs
- Cause: leases last 45 s and the worker has one main thread; a login may take 90 s, and the gateway refuses results without a lease.
- Do: `execute_while_alive`. The pairing token's pipe must outlive the login as well. Added: 2026-12-30.

### A stop needs somebody who answers it
- Symptom: Disconnect left the account "Degraded" for ever.
- Cause: the stop command is queued only for an active lease, and the sweep skipped accounts with a requested disconnect.
- Do: the gateway's sweep sets `disconnected` when no active lease is left. A second click with the current revision must succeed.
- Where: `mt5_vm_control.rs` `expire_stale_state`, test `managed_database_refused_logins_and_lost_workers_do_not_hold_an_account`. Added: 2026-12-30.

### Report the reason of every failed command
- Symptom: the web said only "Degraded", `worker.log` only "worker starting"; it took MT5's journal to find anything.
- Do: `failed_command_code` writes the code to stderr (`worker.log`), the gateway keeps `last_error_code` until the account synchronizes, the web shows a sentence for it.
  New codes of the adapter go into `adapter_error_class` and, if the user can do something about them, into `EXECUTION_LOGIN_ERROR_KEYS`. Added: 2026-12-30.

### Do not repeat a refused login
- Cause: every other failure is tried again when its lease ends; brokers lock accounts after repeated wrong passwords.
- Do: `login_needs_its_owner` releases the lease and leaves the account degraded until its credentials change. Added: 2026-12-30.

### SQL of the gateway is checked in CI only
- There is no PostgreSQL on the dev computer. The tests `managed_database_*` are ignored locally and run in the CI job `execution-rust`. Wait for that job before asking for a deploy.
- They share one database: an account that another test left queued is placed on your worker as well. Give the worker room for it and pick commands by `account_id`.
  Added: 2026-12-30.

### A new lease must replace the old runtime, not collide with it
- Symptom: the account stayed on `MANAGED_WORKER_LEASE_CONFLICT`; only a restart of the worker helped.
- Cause: a runtime whose heartbeat failed was left out of the claims without a word but kept in `leases`. Its lease ended, the gateway sent a login with the next generation, and the
  worker refused it because "the account runs already".
- Do: the generation decides: an equal one is a repeat, a lower one is outdated, a higher one stops what is there first (`release_slot`). Anything that drops a runtime from the
  heartbeat must log the code and stop the runtime (`gives_up`, `stop_lost_runtimes`).
- The code on the web is the last one, not the first: the cause is further up in `worker.log`. Added: 2026-12-30.

### Measure an answer before it is sent, and page it
- Symptom: accounts with some 50 closed trades in the window broke after the login; empty test accounts never did.
- Cause: the adapter treats an oversized frame as fatal and ends. The size was never tested with rows.
- Do: `_fits_one_frame`; history is halved until it fits and `covered_through_ms` says from where to ask on; `read_history_pages` loops. Rows that cannot fit are cut and the family is
  "partial". Keep a frame below the gateway's request limit (256 KiB).
- Where: `phase1_adapter.py`, `managed.rs`. Added: 2026-12-30.

### Numbers that the gateway remembers must survive a restart of the worker
- Symptom: the first login of an account synchronized, every later one failed with `MANAGED_WORKER_SESSION_FENCED` (HTTP 409, `SYNC_REPLAYED_SEQUENCE`).
- Cause: `sync_sequences` began at 1 for each login, while `execution_mt5_vm_sync_state` keeps the last number per account and family.
- Do: numbers follow the clock (`next_sync_sequence`). Test two logins in a row, not one. Added: 2026-12-30.

### Do not put the way out behind the limit of the way in
- Symptom: "Could not disconnect" after a few tries to connect: HTTP 429.
- Do: `connectorRateLimit` (6 in 5 minutes) is for logins only; disconnect and delete have `mutationRateLimit`. A `catch {}` with a fixed sentence hid the 429: show the reason.
- Where: `mt5_connector_handler.go`, test `TestManagedMT5AccountCanBeDisconnectedAndRemovedAfterTooManyLogins`. Added: 2026-12-30.

### Do not raise connection_revision while an EA may pair
- Symptom: the account logged in and stayed on "Synchronizing" for ever; no error anywhere on the worker's side.
- Cause: the EA's token and session carry the revision of the login, and `authenticate` and the readiness gate compare it with the account. The report of the login raised it by one, so
  the EA was refused, and a new token comes only with a new login.
- Do: raise the revision only for a new lease, a request of the user or an ended login; `execution_advance_mt5_managed_readiness` raises both together.
- A test that hands out something production never hands out (here a second token after the login) hides such a fault: let the test live on what the real flow gives.
- Where: `mt5_vm_control.rs` `apply_terminal_ack`, test `managed_database_an_account_gets_ready_with_the_ea_session_of_its_login`. Added: 2026-12-30.

### An MT5 without a user has an almost empty Market Watch
- Symptom: the account was Ready, but the web said "MT5 symbol info missing" for `AUDJPYm`; the account's list had 91 symbols, nearly all with USD.
- Cause: `SymbolsTotal(true)` counts the Market Watch only. A user fills it by hand; in the worker's MT5 it holds the broker's defaults and the symbols MT5 adds for conversions.
- Do: `SymbolSelect` every symbol that can be traded, again in every cycle, because the broker's list arrives in parts. A symbol shown a moment ago has a zero price: do not send it.
- Where: `MarketLensExecutionEA.mq5` `ShowTradableSymbols` (1.28), `test_managed_bootstrap.py`. Added: 2026-12-30.

### Send every price faster than the gateway lets it age
- Symptom, from the code: a market order with a stop loss is refused about half of the time with 91 symbols ("entry or fresh reference price is required").
- Cause: 32 symbols went out every 10 s, so 91 symbols needed 30 s, and `MAX_QUOTE_AGE` is 15 s.
- Do: plan the whole cycle, not the batch: the batches are spread over 10 s, counted from the start of the cycle. The contract test compares EA and gateway numbers; keep it when one of them changes.
- Where: `MarketLensExecutionEA.mq5` `InstrumentBatchIsDue`, `main.rs` `MAX_QUOTE_AGE`, test `test_every_symbol_has_a_price_the_gateway_still_accepts`. Added: 2026-12-30.

### A deploy that changes only the gateway does not restart the worker
- Symptom: the fix was on production, the account still stood on "Synchronizing" with the same `connection_revision`.
- Cause: with an unchanged agent, adapter, EA and launcher the installer answers `ADOPTED`; the login goes on, and an EA token comes only with a new login.
- Do: compare `connection_revision` before and after; if it did not move, disconnect and reconnect the account on the web.
- Where: `tools/Install-ProductionManagedWorker.ps1`. Added: 2026-12-30.

### In MT5 a price of 0.0 means "none"
- Symptom: a Ready account that traded was "Degraded" after the next login, `MANAGED_WORKER_SESSION_REQUEST_REJECTED`.
- Cause: a plain limit order has `price_stoplimit` 0.0 and a market order in the history may have `price_open` 0.0; the tables had `CHECK (... > 0)`, so the insert failed.
- Do: `_price` in `phase4_snapshots.py` for an optional price, `>= 0` in the table for a required one. Do not test the storage with empty lists: put real shaped rows in
  `testdata/open_account_rows.json`, which the worker's test produces and the gateway's database test stores.
- Where: `test_phase4_snapshots.py` `GatewayContractTests`, `managed_database_four_authoritative_families_publish_ready_state_atomically`. Added: 2026-12-30.
