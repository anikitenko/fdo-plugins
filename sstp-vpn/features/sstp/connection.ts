import type {
  requestScopedProcessOperationStart,
  requestScopedProcessOperationStop,
  getScopedProcessOperationStatus,
  listScopedProcessOperations,
  ScopedProcessSession,
  ScopedProcessStatus,
  ScopedProcessIssue,
} from "@anikitenko/fdo-sdk";
import { connectionPlan, networks, readinessLabels } from "./network";
import { createOutputConsole, type OutputLine } from "./output";
import { isConnectRequest, isEmptyRequest, type ConnectionSnapshot } from "./contracts";

interface Dependencies {
  getSecret(key: string): Promise<string | null>;
  start: typeof requestScopedProcessOperationStart;
  stop: typeof requestScopedProcessOperationStop;
  status: typeof getScopedProcessOperationStatus;
  list: typeof listScopedProcessOperations;
}

function failed(diagnostic: string, retrySafe = false): ConnectionSnapshot {
  return { state: "Error", diagnostic, retrySafe };
}

function terminal(status: ScopedProcessStatus) {
  return ["cancelled", "stopped", "exited", "failed"].includes(status.phase);
}

function describe(issue: ScopedProcessIssue) {
  const setup = issue.stage === "setup";
  const stage = setup && issue.stepIndex !== undefined ? readinessLabels[issue.stepIndex] : undefined;
  const step = issue.stepIndex === undefined ? undefined : issue.stepIndex - (setup ? readinessLabels.length : 0);
  const action =
    stage ?? (step === undefined
      ? issue.stage
      : step < networks.length
        ? (issue.stage === "cleanup" ? "Remove " : "Add ") + networks[step]
        : step === 2
          ? "Flush DNS cache"
          : "Refresh DNS resolver");
  const exit = issue.signal
    ? " · " + issue.signal
    : issue.exitCode != null
      ? " · exit " + issue.exitCode
      : "";
  return action + " · " + (issue.reason ?? issue.code) + exit;
}

function startFailure(code: string, reason?: string) {
  switch (reason ?? code) {
    case "CWD_OUTSIDE_ALLOWED_ROOTS":
    case "CWD_PATH_NOT_ABSOLUTE":
      return "Allow /tmp in sstpc, sstp-ppp-delay and sstp-ppp-ready and the FDO launch directory in sstp-network.";
    case "COMMAND_NOT_ALLOWLISTED":
      return "Check /opt/homebrew/sbin/sstpc, /bin/sleep, /usr/sbin/scutil and the sstp-network executable paths.";
    case "ACCESS_DENIED":
      return "Enable approval reuse for both sstpc and sstp-network in Manage Plugins.";
    case "CAPABILITY_DENIED":
      return "Grant sstpc, sstp-network, sstp-ppp-delay, sstp-ppp-ready, elevated start and approval reuse in Manage Plugins.";
    case "HOST_UNSUPPORTED":
      return "This connection needs FDO with SDK 1.12.0 and single-operation administrator approval.";
    default:
      return "SSTP request failed · " + (reason ?? code);
  }
}

export function createConnectionAdapter(api: Dependencies) {
  let view: ConnectionSnapshot = { state: "Disconnected" };
  let lines: OutputLine[] = [];
  let id: string | undefined;
  let revision = -1;
  let reconcile = true;
  let disposed = false;
  let launch: Promise<void> | undefined;
  let stop: Promise<void> | undefined;
  let stopping = false;
  let stopAfterRecovery = false;
  let polling: Promise<void> | undefined;
  let generation = 0;

  function snapshot(): ConnectionSnapshot {
    return { ...view, ...(id ? { operationId: id } : {}), output: lines.slice() };
  }

  function recovering(message = "Checking the last operation before reconnecting…") {
    reconcile = true;
    view = { ...failed(message), recovering: true };
  }

  function apply(status: ScopedProcessStatus) {
    if (id !== status.operationId || status.revision < revision) return;
    revision = status.revision;
    reconcile = false;
    if (terminal(status)) {
      const issues = [
        status.failure,
        status.stopFailure,
        ...(status.cleanupFailures ?? []),
        status.releaseFailure,
      ]
        .filter((issue): issue is ScopedProcessIssue => !!issue)
        .map(describe);
      const safe = status.retrySafe === true;
      if (status.phase === "failed" || !safe || issues.length) {
        const cause = [...new Set(issues)].join(" · ") || "Check the last operation in Manage Plugins.";
        view = failed(cause + (safe ? "" : " Review cleanup before reconnecting."), safe);
      } else {
        view = {
          state: "Disconnected",
          retrySafe: true,
          diagnostic:
            status.phase === "cancelled"
              ? "Connection cancelled."
              : status.phase === "exited"
                ? "SSTP exited. Cleanup complete."
                : "Disconnected. Route cleanup and DNS refresh complete.",
        };
      }
      stopping = false;
      id = undefined;
      return;
    }
    if (stopping || ["stopping", "cleanup", "releasing"].includes(status.phase)) {
      view = {
        state: "Disconnecting",
        diagnostic:
          status.phase === "cleanup"
            ? "Restoring routes and refreshing DNS · " + ((status.stepIndex ?? 0) + 1) + " of 4"
            : status.phase === "releasing"
              ? "Releasing administrator approval…"
              : "Stopping SSTP…",
      };
    } else if (status.phase === "running") {
      view = { state: "Connected", diagnostic: "VPN routes are active. DNS refresh complete." };
    } else {
      view = {
        state: "Connecting",
        diagnostic:
          status.phase === "authorizing"
            ? "Waiting for administrator approval…"
            : status.phase === "setup"
              ? readinessLabels[status.stepIndex ?? 0] ??
                "Configuring routes and DNS · " + ((status.stepIndex ?? 0) - readinessLabels.length + 1) + " of 4"
              : "Waiting for the SSTP tunnel…",
      };
    }
  }

  async function refresh() {
    const epoch = generation;
    try {
      if (reconcile) {
        const reply = await api.list();
        if (epoch !== generation) return;
        if (!reply.ok)
          return recovering("Could not check SSTP operations · " + reply.code + ". Retrying…");
        const active = reply.result.filter((item) => !terminal(item));
        if (active.length > 1)
          return recovering("Multiple active operations. Review them in Manage Plugins.");
        const current = id
          ? reply.result.find((item) => item.operationId === id)
          : (active[0] ?? reply.result.find((item) => item.retrySafe !== true) ?? reply.result.at(-1));
        if (!current) {
          if (id)
            return recovering(
              "The previous operation is unconfirmed. Check Process operations in Manage Plugins.",
            );
          reconcile = false;
          view = { state: "Disconnected", retrySafe: true };
          return;
        }
        id = current.operationId;
        revision = -1;
        apply(current);
        if (stopAfterRecovery) {
          stopAfterRecovery = false;
          if (id && !terminal(current)) {
            stopping = true;
            stop = requestStop(id).finally(() => {
              stop = undefined;
            });
          }
        }
      } else if (id) {
        const reply = await api.status(id);
        if (epoch !== generation) return;
        if (reply.ok) apply(reply.result);
        else recovering("SSTP status unavailable · " + reply.code + ". Checking the host…");
      }
    } catch {
      if (epoch === generation) recovering();
    }
  }

  async function status(payload: unknown = {}) {
    if (!isEmptyRequest(payload)) return failed("Status expects an empty request.");
    if (!launch && !stop && !disposed && (id || reconcile)) {
      polling ??= refresh().finally(() => {
        polling = undefined;
      });
      await polling;
    }
    return snapshot();
  }

  async function output(session: ScopedProcessSession, password: string, code: string) {
    const console = createOutputConsole(password, code, lines);
    void session.exited.catch(() => {});
    try {
      if (session.events)
        for await (const event of session.events) {
          if (disposed || event.sessionId !== session.sessionId) break;
          if (event.type === "gap") console.gap(event.stream, event.droppedBytes);
          if (event.type === "output") console.consume(event.stream, event.data);
        }
    } catch {
      // Only the host status determines readiness and cleanup. Never display raw errors.
    } finally {
      console.finish();
      await session.unsubscribe().catch(() => {});
    }
  }

  async function begin(code: string) {
    let password;
    try {
      password = await api.getSecret("sstpc.password");
    } catch {
      stopping = false;
      view = failed("Check read access to sstpc.password in FDO Credentials.", true);
      return;
    }
    if (disposed || stopping) {
      view = { state: "Disconnected" };
      stopping = false;
      return;
    }
    if (!password) {
      view = failed("Add sstpc.password in FDO Credentials.", true);
      return;
    }
    let plan;
    try {
      plan = connectionPlan(password + code);
    } catch {
      stopping = false;
      view = failed("Could not select a free PPP interface. Check the active VPN connections.", true);
      return;
    }
    try {
      const reply = await api.start(plan);
      if (!reply.ok) {
        stopAfterRecovery = stopping && reply.code === "TIMEOUT";
        stopping = false;
        if (["TIMEOUT", "UNAVAILABLE", "OPERATION_CONFLICT"].includes(reply.code)) {
          if (reply.code === "TIMEOUT") id = reply.correlationId;
          recovering();
        } else view = failed(startFailure(reply.code, reply.reason), true);
        return;
      }
      id = reply.result.operationId;
      revision = -1;
      if (reply.result.session) void output(reply.result.session, password, code);
      if (stopping || disposed) await requestStop(id);
    } catch {
      stopping = false;
      recovering();
    }
  }

  async function connect(payload: unknown) {
    if (!isConnectRequest(payload)) return failed("Enter a fresh one-time code.", true);
    if (reconcile) await status();
    if (disposed || launch || stop || id || reconcile || view.retrySafe === false) return snapshot();
    generation++;
    stopping = false;
    lines = [];
    view = { state: "Connecting", diagnostic: "Requesting administrator approval…" };
    launch = begin(payload.code).finally(() => {
      launch = undefined;
    });
    return snapshot();
  }

  async function requestStop(operationId: string) {
    try {
      const reply = await api.stop(operationId);
      if (reply.ok) apply(reply.result);
      else {
        stopping = false;
        recovering("Checking the disconnect result · " + reply.code);
      }
    } catch {
      stopping = false;
      recovering();
    }
  }

  async function disconnect(payload: unknown = {}) {
    if (!isEmptyRequest(payload)) return failed("Disconnect expects an empty request.");
    if (reconcile && !launch && !id) await status();
    if (stop || stopping || (!launch && !id)) return snapshot();
    generation++;
    stopping = true;
    view = { state: "Disconnecting", diagnostic: "Stopping SSTP…" };
    if (id)
      stop = requestStop(id).finally(() => {
        stop = undefined;
      });
    return snapshot();
  }

  return {
    connect,
    disconnect,
    status,
    async dispose() {
      disposed = true;
      await disconnect();
      await Promise.allSettled([launch, stop]);
      lines = [];
    },
  };
}
