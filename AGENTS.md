# Repository agent instructions

## Production backend command

When the user says **build backend production** or **run backend**, execute this command from the
repository root on the Windows production host:

```powershell
.\run-backend-production.ps1
```

Use no switches in the normal case. Do not substitute `build-production.ps1`, a direct `go build`,
`api.exe`, or individual Python bridge commands; those are artifact-build or manual-recovery paths.
The canonical runner owns pull, MT5 market-data runtime provisioning, staged API build, forward
migration, safe restart, and local/public health gates. Port `8787` is browser/account-local and is
not part of the multi-user backend runner.

The managed MT5 worker (`backend/bridge/mt5_vm`, `mt5-vm-agent`) is prepared once per host with
`tools\Setup-ManagedMT5.ps1`, which also sets `EXECUTION_MT5_MANAGED_WORKER_ENABLED=true` in
`backend/.env`. From then on the runner installs, checks and starts it. Without that setup the backend
starts without the worker. See `docs/MT5_BAREMETAL_MANAGED_EA_RUNBOOK.md`.

Use `-SkipPull`, `-SkipBuild`, `-SkipMigrations`, or `-SkipPublicHealthCheck` only when the user
explicitly requests recovery behavior.

## Lessons from past bugs

Before changing frontend chart, data, UI or test code, read
`.claude/skills/marketlens-lessons/SKILL.md` and the reference file for the area you touch
(viewport/zoom, series/drawings, data/backend, UI/CSS, testing, TradingView parity, tooling).
After fixing a bug or flaky test, add the lesson there using the format in that file; any agent
may add, correct or delete lessons.
