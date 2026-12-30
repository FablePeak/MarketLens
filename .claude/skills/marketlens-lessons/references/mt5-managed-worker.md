# Managed MT5 worker, its EA and its PowerShell setup

Measured with MT5 build 6333 and 6410 on Windows 10, 2026-12-30. No broker login was made for these.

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
