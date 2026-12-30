# Managed MT5 accounts: set up and run

A user types login, password and server on the web; a worker on the backend host runs MT5 and the EA for that account.
Demo accounts only: the worker refuses Live accounts by design (`passes_phase1_demo_gate`).

## Set up (once per host)

On the production host, as the Windows user that runs the backend, with the backend running and that user signed in to Windows:

```powershell
.\tools\Setup-ManagedMT5.ps1
```

No administrator is needed. It can be run again at any time. What it does:

1. Copies the program files of the market-data MT5 (`MT5_TERMINAL_PATH`) to `C:\ProgramData\MarketLens\mt5\slot-01`. The market-data MT5 itself is
   only read. It must not be older than the build the EA was compiled with; if it is, the setup says so.
2. Allows that MT5 to call `http://127.0.0.1:8790` and allows algo trading. An MT5 window opens and closes by itself, twice.
   **Nobody logs in there**, and a click in it can disturb the setup; if that happened, run the setup again. A small probe EA then calls the
   gateway for real; without its answer the setup stops and says what to do by hand.
3. Writes `bootstrap.token`, `managed-worker-install-input.json` and the `EXECUTION_MT5_*` worker keys in `backend\.env`.
4. Runs `run-backend-production.ps1`, which builds and installs the worker as the Scheduled Task "MarketLens MT5 Worker" and starts it after the backend.
   If the worker does not start, the backend stays up and the run ends with the last lines of `worker.log`.

`EXECUTION_MT5_IDENTITY_HMAC_KEY_FILE` must already be set; the backend does not start without it.

If step 4 stops with an error, steps 1 to 3 are done and need not be repeated: fix it and run `.\run-backend-production.ps1`.

The build needs Go and Rust. Rust for MSVC also needs Microsoft's C++ tools and the Windows SDK. `.\build-production.ps1 -CheckToolchain` compiles a small test
program with them and names what is missing; `.\build-production.ps1 -InstallCompiler` installs it (administrator rights). The setup checks this first.

## Connect an account

On the web: Trade, Add, "Connect through the backend", then login, master password and exact server name of a Demo account. The password goes from the
browser to the backend and into Windows Credential Manager; it is in no file, no database and no log. One slot means one managed account at a time.

MT5 can only reach servers in its own list. The worker copies the best list of the MT5s on this host before every login. When the web says that MT5 got no answer
although the server name is right, log in to that server once in the market-data MT5 (File, Login to Trade Account), then connect again on the web.

## Every deploy

`run-backend-production.ps1` calls the installer on each build. An install that is current is adopted, a changed worker, adapter or EA is installed again.

The worker's MT5 never updates itself, because that asks for administrator rights: the worker discards downloaded updates before each start. When a broker
wants a newer build, update the market-data MT5 and run the setup again; it copies the newer program files.

## When something is wrong

| Look at | For |
|---|---|
| `C:\ProgramData\MarketLens\mt5\worker\logs\worker.log` | Starts, stops and the error class of the worker. The launcher starts it again after a failure |
| `Get-ScheduledTask 'MarketLens MT5 Worker'` | Whether the task is `Running` |
| `%APPDATA%\MetaQuotes\Terminal\<id>\logs` and `MQL5\Logs` | MT5's own journal and the EA. `<id>` is the MD5 of the upper-case install path |

- `managed MT5 worker: ProvisionAccount failed: <code>` in `worker.log` says why a login failed; the web shows the same reason in the account's row.
- `MT5_LOGIN_FAILED`: the broker refused login, password or server. It is not tried again until the credentials are changed on the web.
- `MT5_IPC_TIMEOUT`: the server name is wrong or missing in MT5's list, see "Connect an account".
- `RUNTIME_PATH_ESCAPED`: a folder of the slot really lies somewhere else (link, or an app that redirects `%APPDATA%`).
- `EA_BOOTSTRAP_PIPE_*`: the EA did not fetch its pairing token. It needs EA 1.27 or newer.
- WebRequest error 4014 in the EA's log: run the setup again.

## Turn it off

Set `EXECUTION_MT5_MANAGED_WORKER_ENABLED=false` in `backend\.env`, stop and disable the Scheduled Task, then run `run-backend-production.ps1`.
Accounts paired with a user's own MT5 and EA do not depend on the worker.
