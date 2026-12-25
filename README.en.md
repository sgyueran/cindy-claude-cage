<p align="center">
  <img src="./plugin/assets/icon.png" alt="Claude · Cage Icon" width="128" height="128" />
</p>

<h1 align="center">Claude · Cage (<code>claude-cage-acp</code>)</h1>

<p align="center">
  Bridge <strong>Claude Code</strong> inside your local Windows <strong>Claude Cage</strong> Debian VM into <strong>Cindy</strong> as a native ACP execution engine.
</p>

<p align="center">
  <a href="./README.md">中文</a> ·
  <a href="./README.en.md"><strong>English</strong></a>
</p>

<p align="center">
  <img alt="Cindy >= 0.1.204" src="https://img.shields.io/badge/Cindy-%3E%3D%200.1.204-2563eb?style=flat-square" />
  <img alt="Platform Windows" src="https://img.shields.io/badge/Platform-Windows-0078d4?style=flat-square" />
  <img alt="Node >= 20" src="https://img.shields.io/badge/Node-%3E%3D%2020-339933?style=flat-square" />
  <img alt="Zero Runtime Deps" src="https://img.shields.io/badge/Dependencies-0%20runtime-0f766e?style=flat-square" />
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" />
</p>

---

## Overview

**Claude · Cage** is a native [Cindy](https://github.com/makecindy/cindy) ACP harness plugin (`schemaVersion: 3`, `id: "claude-cage-acp"`) that runs Claude Code directly inside your local Windows **Claude Cage** Debian VM. It ships with **zero runtime dependencies**, requires **zero extra packages inside the guest VM**, and enforces **fail-closed safety checks** plus **strict shared-folder isolation**—never silently falling back to a host Windows Claude installation.

## Key Features

- **Isolated Guest Execution**: Launches the guest's native `claude` binary (`stream-json`) via `cage.exe run` and a minimal Node bootstrapper with zero guest installs and zero `node_modules`.
- **Fail-Closed `cage-safety/3` Gate & Continuous Lease**:
  - Verifies VM readiness, all 11 `cage-safety/3` checks, locked proxy routing (UDP & IPv6 blocked), and the bound account's SHA-256 subject fingerprint before launch.
  - Renews short-lived leases (`<= 15s`) continuously during execution; any gate closure, route drift, or account change immediately terminates the guest process group.
- **Strict Shared-Folder Boundary & Bidirectional Path Remapping**:
  - Only directories explicitly shared in Claude Cage can start a session. Unshared folders, symlink/junction escapes, and malformed paths are blocked before launch with localized `action-required` errors and a direct link to plugin settings—no guest scratch fallback.
  - Bidirectional Windows ↔ Linux path translation covers tool inputs, file locations, tool outputs, and streamed assistant text (including cross-chunk sliding-window path remapping with backtick, CJK punctuation, and sentence-period awareness) while refusing traversal (`..`) and NTFS ADS (`:`).
- **Multi-Account Binding & Throttled Subscription Quota**:
  - View managed Cage accounts and optionally pin a specific account (`setBoundAccount`).
  - Reports 5h / 7d subscription quota to Cindy (`reportsUsage: true`) with persistent TTL throttling (5m active / 60m idle + short error cooldown + in-flight probe coalescing).
- **Full Cindy ACP Support & Native Settings UI**:
  - Live guest Claude model catalog, reasoning effort levels (`thought_level`), permission modes (`default`, `acceptEdits`, `auto`, `plan`), per-tool approval (`session/request_permission`), `contextSnapshot` v1, `systemPrompt`, `session/resume`, `session/cancel`, and `session/close`.
  - CSP-safe, bilingual (`en` / `zh-CN`), Light/Dark theme-adaptive Settings UI showing `cage.exe` detection, all 11 safety checks, masked exit IP, shared folders, account binding, and subscription quota bars.

## Architecture

```mermaid
flowchart LR
    Cindy["Cindy Host (>= 0.1.204)"]
    Main["main.js (Resident Logic Page)"]
    Settings["settings.html / settings.js (Settings UI)"]
    Worker["worker.js (JSON-RPC stdio)"]
    ACP["cage-acp.js (ACP Harness Entry)"]
    Guard["cage-guard.js & path-map.js\n(Safety Gate / Lease / Path Map)"]
    Cage["cage.exe (Windows Host CLI)"]
    Guest["Debian VM Bootstrap\n~/.local/bin/claude (stream-json)"]

    Cindy <--> Main
    Cindy <--> Settings
    Main <--> Worker
    Settings <--> Main
    Cindy <--> ACP
    Worker --> Guard
    ACP --> Guard
    Guard --> Cage
    ACP <--> Cage
    Cage <--> Guest
```

## Requirements

- **OS**: Windows (x64)
- **Cindy**: `>= 0.1.204`
- **Claude Cage**: Installed with its Debian VM running, `cage-safety/3` gate open, a signed-in managed Claude account, and your target workspace shared
- **Node.js** (for local tests only): `>= 20.0.0`

## Installation & Quick Start

1. Package the `plugin/` directory with Cindy Forge (producing `claude-cage-acp-1.0.0.cindy`) and install/enable it in Cindy.
2. Open **Plugins → Claude · Cage → Settings** in Cindy to verify `cage.exe`, the 11 `cage-safety/3` checks, shared folders, and your bound Claude account.
3. Check **Settings → Model Providers → Claude · Cage** for the live guest model catalog and subscription quota.
4. Create a Cindy task in any folder shared with Claude Cage and select **Claude · Cage** as the engine.

## Local Testing

Zero external dependencies—uses Node's built-in test runner:

```bash
npm test
```

Runs all **28 unit & regression tests** covering safety admission, shared-folder boundaries, streaming cross-chunk path remapping, ACP lifecycle, quota throttling, and static manifest/CSP contracts.

## License

Released under the [MIT License](./LICENSE).
