# Antigravity Quota Bridge

[中文](README.md)

**Unofficial Windows tool; not affiliated with T3 Tools or Google.** Reads the local Antigravity CLI `/usage` command and exposes T3 Code's HTTP quota contract on loopback. An optional, version-locked patch renders quota cards in the T3 desktop interface.

Requires Windows, Node.js 22.12+, your own installed T3 Code and Antigravity CLI, and an existing Antigravity OAuth sign-in in T3. API-key-only profiles are not supported. No T3/Google binaries or account files are distributed.

## Start

Extract the source into a short, writable local path, then run PowerShell in that directory:

```powershell
npm run configure
npm run doctor
npm run probe
npm start
npm run status
npm run t3-config
```

The core service needs no third-party runtime dependencies. Configuration discovery only reads T3 settings and resolves its instance-specific profile; it never writes to T3 or automatically signs in. For multiple instances, use `npm run configure -- --instance YOUR_INSTANCE_ID`. Existing configuration is only replaced with `--force`.

Add an HTTP quota source in T3 pointing to `http://127.0.0.1:8731/usage`, enable it, and leave authentication blank unless you configured a local bearer token. Alternatively merge the printed JSON into `usageLimitSources` yourself. A temporary 503 during cold start is expected.

Use `--t3-userdata`, `--binary` and `--profile` to override discovery. The profile is the directory containing `antigravity-acp`. See [config.example.json](config.example.json). Runtime data stays under this project's `data` directory. T3-managed CLI installations and an `agy.exe` on PATH are supported; CLI version and response compatibility are checked by the real probe.

## Optional card interface

See [ui/README.md](ui/README.md). Install the pinned developer dependency with `npm ci --ignore-scripts --no-audit --no-fund`, verify the installation hash, then close T3 before applying. The patch supports only the verified Windows T3 v0.1.13 build. Unknown versions and unsafe rollbacks are refused. The HTTP source remains usable without it.

## Stop and privacy

`npm stop` stops only this checkout's service and removes its private authentication copy. Remove the HTTP source in T3 to disconnect it; restore the UI patch before deleting its backup. No autostart or system service is installed.

Credentials are copied to a private Windows-ACL directory before CLI execution; originals remain read-only. CLI output is parsed in memory and is not logged. The service binds only to `127.0.0.1`; optional bearer authentication uses `token` in ignored local config or `AGY_QUOTA_TOKEN`. Proxy/certificate variables are inherited, while other model keys are excluded. CLI unpacking may need roughly 1 GB of temporary space. Never share local configuration, runtime data or logs.

The bridge uses the official CLI, not internal Google APIs. It checks reported turn/token counts and stops automatic reads if it cannot establish that a probe avoided inference consumption. Inspect the cause before explicitly resetting a circuit breaker. Cached errors and expired values return 503 rather than misleading fresh quota data.

The service and one-shot probe share persistent circuit-breaker state and an exclusive runtime lease. Stop this checkout's service before running a probe or resetting the breaker. After a crash, `data/state/runtime.lock` can remain: verify its recorded PID has exited and no service/probe for this checkout is running before manually removing that lock. Keep `probe.json` intact.

Before `/usage`, the bridge durably saves an `unconfirmed-run` guard and clears it only after a valid zero-consumption response. Failed writes prevent execution. Interrupted, timed-out or invalid responses can leave this guard across restarts. Unreadable or corrupt safety state also blocks reads; investigate before explicitly resetting it.

## Validation and source archive

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run test:ui
npm run check:release
npm run build:release
```

Offline tests use synthetic credentials and fake CLIs. The release ZIP excludes local data, credentials, binaries, experiments and dependencies. Windows CI is configured for Node 22/24; remote CI cannot be verified until the repository is uploaded.

Locally verified integration: Windows, T3 v0.1.13, Antigravity CLI 1.5.20, Node 24.18.1. Other combinations need their own probe. Full T3 monorepo type checking, lint and upstream browser suites were not run. Precise reset timestamps on touch-only devices remain dependent on T3's tooltip behavior.

MIT. Preserve [LICENSE](LICENSE), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the upstream notices in `licenses/`.
