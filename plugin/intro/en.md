Requires **Windows** with **Claude Cage** installed, its Debian VM running, a passing safety gate, and a signed-in managed Claude account inside Cage.

### What it does

- **Isolated execution inside Cage**: Runs Claude Code directly inside the Cage Debian VM with zero extra packages installed in the guest. Never silently falls back to a host Windows Claude installation.
- **Fail-closed safety gate & lease**: Continuously verifies VM health, `cage-safety/3` checks, locked proxy routing (UDP & IPv6 blocked), and bound account identity. Any drift or lease expiry immediately terminates the guest session.
- **Strict shared-folder boundary**: Only folders explicitly shared in Claude Cage can start a task. Unshared directories are blocked before launch with a clear prompt to share them first.
- **Models, approvals & quota**: Surfaces Cage Claude models, reasoning effort levels, permission modes, per-tool approvals, and throttled subscription quota inside Cindy.

### Getting started

1. Open this plugin's **Settings** to confirm `cage.exe`, the safety gate, shared folders, and your bound Claude account.
2. Create a Cindy task in a folder shared with Claude Cage and choose **Claude · Cage** as the engine in **Settings → Model Providers**.
