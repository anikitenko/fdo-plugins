import { randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import type { ScopedProcessCommand, ScopedProcessPlan } from "@anikitenko/fdo-sdk";

import { endpoint, networks, username } from "../../config";
export { networks };

// The host approves literal arguments before starting the tunnel. Request the
// same unused unit from pppd that we name in each interface-bound route.
export function nextPppUnit(interfaces: string[]) {
  const busy = new Set(interfaces);
  for (let unit = 0; unit < 256; unit++) {
    if (!busy.has("ppp" + unit)) return unit;
  }
  throw new Error("No available PPP interface.");
}

// The network scope permits the FDO launch directory. The sstpc scope separately allows /tmp.
function tool(command: string, ...args: string[]): ScopedProcessCommand {
  return { scopeId: "sstp-network", command, args, elevated: true, timeoutMs: 15000 };
}

function route(action: "add" | "delete", network: string, device: string) {
  return tool("/sbin/route", "-n", action, "-net", network, "-interface", device);
}

function refreshDNS() {
  return [
    tool("/usr/bin/dscacheutil", "-flushcache"),
    tool("/usr/bin/killall", "-HUP", "mDNSResponder"),
  ];
}

export const readinessLabels = [
  "Waiting for the PPP interface to initialize",
  "Checking IPv4 for this PPP service",
  "Checking IPv4 on the selected PPP interface",
];

function waitForIPv4(key: string): ScopedProcessCommand {
  return {
    scopeId: "sstp-ppp-ready",
    command: "/usr/sbin/scutil",
    args: ["-w", "State:/Network/" + key + "/IPv4", "-t", "15"],
    cwd: "/tmp",
    elevated: false,
    timeoutMs: 18000,
  };
}

export function connectionPlan(credential: string, interfaces = Object.keys(networkInterfaces())): ScopedProcessPlan {
  const unit = nextPppUnit(interfaces);
  const device = "ppp" + unit;
  // A fresh ID prevents another connection's service record satisfying the check.
  const serviceId = randomUUID().toUpperCase();
  // A wait started during PPP negotiation can miss the macOS notification.
  // Give IPCP time to settle, then require both keys even after the delay.
  const readiness: ScopedProcessCommand[] = [
    {
      scopeId: "sstp-ppp-delay",
      command: "/bin/sleep",
      args: ["2"],
      cwd: "/tmp",
      elevated: false,
      timeoutMs: 3000,
    },
    waitForIPv4("Service/" + serviceId),
    waitForIPv4("Interface/" + device),
  ];
  return {
    primary: {
      scopeId: "sstpc",
      command: "/opt/homebrew/sbin/sstpc",
      cwd: "/tmp",
      elevated: true,
      args: [
        "--log-level",
        "4",
        "--log-stdout",
        "--cert-warn",
        "--tls-ext",
        "--user",
        username,
        "--password",
        credential,
        endpoint,
        "require-mschap-v2",
        "noauth",
        "noipdefault",
        "noccp",
        "refuse-eap",
        "refuse-pap",
        "refuse-mschap",
        "nodefaultroute",
        "usepeerdns",
        "serviceid",
        serviceId,
        "unit",
        String(unit),
      ],
    },
    output: true,
    reuseElevation: true,
    elevationMessage:
      `Start SSTP on ${device}, route ${networks.join(" and ")} over it and refresh DNS. Remove those routes and refresh DNS on disconnect.`,
    readyWhen: "Connection Established",
    setup: [
      ...readiness,
      ...networks.map((network) => route("add", network, device)),
      ...refreshDNS(),
    ],
    cleanup: [
      ...networks.map((network, index) => ({
        ...route("delete", network, device),
        ifSetupSucceeded: readiness.length + index,
        ignoreNonzeroExit: true,
      })),
      ...refreshDNS(),
    ],
  };
}
