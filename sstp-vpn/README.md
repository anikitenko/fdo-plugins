# Install SSTP VPN with SDK 1.12.0

Use FDO Desktop for macOS with the [operation broker](https://github.com/anikitenko/fdo/issues/56) and the Homebrew SSTP client installed at `/opt/homebrew/sbin/sstpc`.

This checkout contains a non-resolving example server and two documentation networks. **Before building**, edit `config.ts` in a private copy. Set the endpoint (host and port), username and both destination networks in CIDR notation. Keep the password in FDO credentials under `sstpc.password` and supply the one-time code only when connecting. Keep your local configuration out of Git.

## Installation

1. Disconnect any existing tunnel. In **Create a plugin**, select the **sstp-vpn** folder. Keep **sstp-vpn** as the ID. Choose **Build from source**. For an upgrade, choose **Review replacement**, then **Replace plugin**. This preserves the current settings and credential association.
2. In **Manage Plugins**, under scoped process execution, keep the four scopes listed below, process start, elevated start and the read-only credential grants. Enable **Reuse administrator approval for one operation** (`system.process.session.elevated`).
3. Edit **sstpc** and **sstp-network** individually. In each scope check **Reuse administrator approval for this connection**, then save. Restart the plugin if prompted. This allows the plugin to request one fixed plan per connection. It does not store your administrator password.
4. Leave the **sstpc.password** secret in FDO. Enter only a fresh one-time code in the plugin, click **Connect**, review the twelve commands in FDO and approve the macOS prompt. Check that the state reaches **Connected**. Click **Disconnect** and wait for **Disconnected**. A new connection requires fresh approval.

## Expected scope settings

| Scope | Allowed executables | Working directory |
| --- | --- | --- |
| sstpc | /opt/homebrew/sbin/sstpc | /tmp |
| sstp-network | /sbin/route, /usr/bin/dscacheutil, /usr/bin/killall | Inherited FDO launch directory. Allow at least 15 seconds per command. |
| sstp-ppp-delay | /bin/sleep | /tmp. Allow first argument `2` and cap runtime at 3 seconds. |
| sstp-ppp-ready | /usr/sbin/scutil | /tmp. Allow first argument `-w` and cap runtime at 18 seconds. |

Both PPP checks and the delay run without elevation. Leave approval reuse off for these two scopes. FDO checks the first argument. The plugin submits the full argument list as part of the fixed operation.

After `Connection Established`, the plugin pauses for two seconds, then checks the new PPP service and the selected interface for IPv4. Each check waits up to 15 seconds. If either check fails, the operation stops before adding any routes. The plugin requests a free unit from pppd and uses `-interface pppN` for the two configured networks. Both routes and DNS refresh must succeed before the plugin shows **Connected**.

Cleanup requests deletion only for routes whose add step succeeded. A nonzero delete exit is recorded and tolerated because macOS may already have removed the interface. Both DNS refresh steps remain scheduled. If an operation is unconfirmed or cleanup fails, check **Manage Plugins → Process operations** before reconnecting.
