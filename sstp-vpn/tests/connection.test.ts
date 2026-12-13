import { endpoint, networks, username } from "../config";
import type { ScopedProcessPlan, ScopedProcessStatus } from "@anikitenko/fdo-sdk";
import { deepStrictEqual, equal, match, ok, throws } from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createConnectionAdapter } from "../features/sstp/connection";

import { connectionPlan, nextPppUnit } from "../features/sstp/network";

type Dependencies = Parameters<typeof createConnectionAdapter>[0];
type StartResponse = Awaited<ReturnType<Dependencies["start"]>>;
type Session = NonNullable<Extract<StartResponse, { ok: true }>["result"]["session"]>;
type Terminal = Awaited<Session["exited"]>;
type ProcessEvent = NonNullable<Session["events"]> extends AsyncIterable<infer Event> ? Event : never;
type Stream = Extract<ProcessEvent, { type: "output" }>["stream"];

const PASSWORD = "synthetic-password";
const CODE = "001234";
const COMBINED = "synthetic-password001234";
const SECRET_KEY = "sstpc.password";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function createMockSession(sessionId: string, withOutput: boolean) {
  const exit = deferred<Terminal>();
  const queue: ProcessEvent[] = [];
  const sequences = { stdout: 0, stderr: 0 };
  let wake: (() => void) | undefined;
  let outputClosed = false;
  let unsubscribed = 0;
  let terminal: Terminal | undefined;

  const events: AsyncIterable<ProcessEvent> = {
    async *[Symbol.asyncIterator]() {
      while (!outputClosed) {
        const event = queue.shift();
        if (event) {
          yield event;
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      }
    },
  };

  const session: Session = {
    sessionId,
    exited: exit.promise,
    ...(withOutput ? { events } : {}),
    async unsubscribe() {
      unsubscribed += 1;
      outputClosed = true;
      queue.length = 0;
      wake?.();
      wake = undefined;
    },
  };

  async function deliver(event: ProcessEvent): Promise<void> {
    ok(withOutput && !outputClosed, "mock output must be available");
    queue.push(event);
    wake?.();
    wake = undefined;
    // Let the adapter's async iterator drain before inspecting its snapshot.
    await setImmediate();
  }

  return {
    session,
    get terminal() {
      return terminal;
    },
    get unsubscribed() {
      return unsubscribed;
    },
    output(stream: Stream, data: string) {
      return deliver({
        type: "output",
        sessionId,
        stream,
        sequence: ++sequences[stream],
        data,
      });
    },
    gap(stream: Stream) {
      const sequence = ++sequences[stream];
      return deliver({
        type: "gap",
        sessionId,
        stream,
        fromSequence: sequence,
        toSequence: sequence,
        droppedBytes: 16,
      });
    },
    end(reason: Terminal["reason"], exitCode: number | null, signal: string | null): Terminal {
      equal(terminal, undefined, "each mock session terminates once");
      const result = { sessionId, reason, exitCode, signal };
      terminal = result;
      exit.resolve(result);
      return result;
    },
  };
}

function fixture(initial?: ScopedProcessStatus, overrides: Partial<Dependencies> = {}) {
  const plans: ScopedProcessPlan[] = [];
  const stops: string[] = [];
  const messages = createMockSession("output-session", true);
  let current = initial;
  const id = "operation-1";
  const update = (phase: ScopedProcessStatus["phase"], extra: Partial<ScopedProcessStatus> = {}) => {
    current = {
      operationId: id,
      phase,
      elapsedMs: 22,
      revision: (current?.revision ?? 0) + 1,
      ...extra,
    };
    return current;
  };
  const adapter = createConnectionAdapter({
    getSecret: async (key) => {
      equal(key, SECRET_KEY);
      return PASSWORD;
    },
    list: async () => ({ ok: true, correlationId: "list", result: current ? [current] : [] }),
    start: async (plan) => {
      plans.push(plan);
      update("authorizing");
      return { ok: true, correlationId: id, result: { operationId: id, session: messages.session } };
    },
    status: async (operationId) => {
      equal(operationId, id);
      ok(current);
      return { ok: true, correlationId: "status", result: current };
    },
    stop: async (operationId) => {
      stops.push(operationId);
      return { ok: true, correlationId: "stop", result: update("stopping") };
    },
    ...overrides,
  });
  async function launch() {
    await adapter.connect({ code: CODE });
    await setImmediate();
    return adapter.status();
  }
  return { adapter, launch, plans, stops, update, messages };
}

test("starts sstpc with the exact endpoint and requested arguments", async () => {
  const { plans, launch } = fixture();
  const accepted = await launch();
  equal(accepted.state, "Connecting");
  equal(plans.length, 1);
  const plan = plans[0];
  equal(plan.reuseElevation, true);
  equal(plan.output, true);
  equal(plan.readyWhen, "Connection Established");
  equal(plan.primary.timeoutMs, undefined);
  equal(plan.primary.command, "/opt/homebrew/sbin/sstpc");
  equal(plan.primary.scopeId, "sstpc");
  equal(plan.primary.cwd, "/tmp");
  equal(plan.primary.elevated, true);
  const serviceId = plan.primary.args?.at(-3);
  ok(serviceId && /^[A-F0-9-]{36}$/.test(serviceId));
  const unit = plan.primary.args?.at(-1);
  ok(unit && /^\d+$/.test(unit));
  deepStrictEqual(plan.primary.args, [
    "--log-level",
    "4",
    "--log-stdout",
    "--cert-warn",
    "--tls-ext",
    "--user",
    username,
    "--password",
    COMBINED,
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
    unit,
  ]);
  deepStrictEqual(plan.setup?.[0], {
    scopeId: "sstp-ppp-delay", command: "/bin/sleep",
    args: ["2"], cwd: "/tmp", elevated: false, timeoutMs: 3000,
  });
  deepStrictEqual(plan.setup?.[1], {
    scopeId: "sstp-ppp-ready", command: "/usr/sbin/scutil",
    args: ["-w", `State:/Network/Service/${serviceId}/IPv4`, "-t", "15"],
    cwd: "/tmp", elevated: false, timeoutMs: 18000,
  });
  deepStrictEqual(plan.setup?.[2], {
    scopeId: "sstp-ppp-ready", command: "/usr/sbin/scutil",
    args: ["-w", `State:/Network/Interface/ppp${unit}/IPv4`, "-t", "15"],
    cwd: "/tmp", elevated: false, timeoutMs: 18000,
  });
  const steps = [...(plan.setup?.slice(3) ?? []), ...(plan.cleanup ?? [])];
  ok(steps.every((s) => s.scopeId === "sstp-network" && s.elevated && s.timeoutMs === 15000));
  const dns = ["/usr/bin/dscacheutil -flushcache", "/usr/bin/killall -HUP mDNSResponder"];
  deepStrictEqual(
    steps.map((step) => [step.command, ...(step.args ?? [])].join(" ")),
    [
      `/sbin/route -n add -net ${networks[0]} -interface ppp${unit}`,
      `/sbin/route -n add -net ${networks[1]} -interface ppp${unit}`,
      ...dns,
      `/sbin/route -n delete -net ${networks[0]} -interface ppp${unit}`,
      `/sbin/route -n delete -net ${networks[1]} -interface ppp${unit}`,
      ...dns,
    ],
  );
  deepStrictEqual(
    plan.cleanup?.map((s) => s.ifSetupSucceeded),
    [3, 4, undefined, undefined],
  );
  deepStrictEqual(
    plan.cleanup?.map((s) => s.ignoreNonzeroExit),
    [true, true, undefined, undefined],
  );
  ok(!JSON.stringify([accepted, plan.elevationMessage, steps]).includes(CODE));
});

test("disconnect acknowledges once and stays busy through cleanup and release", async () => {
  const { launch, adapter, update, stops, plans } = fixture();
  await launch();
  update("running");
  equal((await adapter.status()).state, "Connected");
  await Promise.all([adapter.disconnect(), adapter.disconnect()]);
  deepStrictEqual(stops, ["operation-1"]);
  for (const phase of ["cleanup", "releasing"] as const) {
    update(phase);
    equal((await adapter.status()).state, "Disconnecting");
    await adapter.connect({ code: CODE });
  }
  equal(plans.length, 1);
  update("stopped", { terminationConfirmed: true, retrySafe: true, authorization: "released" });
  equal((await adapter.status()).state, "Disconnected");
  await adapter.disconnect();
  equal(stops.length, 1);
});

test("keeps each SSTP session running until stopped after plain or PID-prefixed readiness", async () => {
  const { adapter, launch, messages, update, plans } = fixture();
  await launch();
  await messages.output("stderr", "sstpc[90763]: Connection Est");
  await messages.output("stderr", "ablished\nConnection Established\n");
  update("setup", { stepIndex: 1 });
  equal((await adapter.status()).state, "Connecting");
  update("running");
  const view = await adapter.status();
  equal(view.state, "Connected");
  equal(view.output?.[0].text, "sstpc[90763]: Connection Established");
  equal(plans.length, 1);
});

test("reads the provisioned password and redacts credential values", async () => {
  const { adapter, launch, messages } = fixture();
  await launch();
  await messages.output("stdout", PASSWORD.slice(0, 5));
  await messages.output("stdout", PASSWORD.slice(5) + CODE + "\n");
  await messages.output("stderr", "code " + CODE + "\n");
  await messages.gap("stdout");
  await messages.output("stdout", "partial\nsafe\n");
  const text = JSON.stringify(await adapter.status());
  for (const value of [PASSWORD, CODE, "partial"]) ok(!text.includes(value));
  match(text, /credential hidden/);
  match(text, /safe/);
});

test("reload reconciles a running operation before starting another one", async () => {
  const { adapter, launch, plans, stops } = fixture({
    operationId: "operation-1",
    revision: 2,
    elapsedMs: 20,
    phase: "running",
  });
  equal((await launch()).state, "Connected");
  equal(plans.length, 0);
  await adapter.dispose();
  deepStrictEqual(stops, ["operation-1"]);
});

test("a failed list blocks connect and later recovers", async () => {
  let count = 0;
  const { launch, plans } = fixture(undefined, {
    list: async () =>
      ++count === 1
        ? { ok: false, code: "UNAVAILABLE", correlationId: "list", error: PASSWORD }
        : { ok: true, correlationId: "list", result: [] },
  });
  const view = await launch();
  equal(plans.length, 0);
  ok(!JSON.stringify(view).includes(PASSWORD));
  await launch();
  equal(plans.length, 1);
});

test("unsafe cleanup keeps retry blocked and preserves failure details", async () => {
  const { launch, update, adapter, plans } = fixture();
  await launch();
  update("failed", {
    failure: { stage: "setup", stepIndex: 4, code: "NONZERO_EXIT", exitCode: 3 },
    cleanupFailures: [{ stage: "cleanup", stepIndex: 2, code: "TIMEOUT" }],
    retrySafe: false,
  });
  const view = await adapter.status();
  ok(view.diagnostic!.includes(networks[1]));
  match(view.diagnostic!, /Flush DNS cache/);
  equal(view.retrySafe, false);
  await launch();
  equal(plans.length, 1);
});

test("cancel while start receipt is pending stops only the owned operation", async () => {
  const gate = deferred<StartResponse>();
  const { adapter, stops } = fixture(undefined, { start: () => gate.promise });
  await adapter.connect({ code: CODE });
  await setImmediate();
  equal((await adapter.disconnect()).state, "Disconnecting");
  gate.resolve({ ok: true, correlationId: "operation-1", result: { operationId: "operation-1" } });
  await setImmediate();
  deepStrictEqual(stops, ["operation-1"]);
});

test("a scope denial identifies the blocked field without leaking host internals", async () => {
  const { launch } = fixture(undefined, {
    start: async () => ({
      ok: false,
      code: "SCOPE_VIOLATION",
      reason: "CWD_OUTSIDE_ALLOWED_ROOTS",
      error: PASSWORD,
      correlationId: "id",
    }),
  });
  const result = await launch();
  match(result.diagnostic!, /\/tmp/);
  ok(!JSON.stringify(result).includes(PASSWORD));
});

test("a missing provisioned secret never submits an operation", async () => {
  const { launch, plans } = fixture(undefined, { getSecret: async () => null });
  match((await launch()).diagnostic!, /sstpc.password/);
  equal(plans.length, 0);
});

test("requests elevated start and recovers from denied or cancelled authorization", async () => {
  for (const phase of ["failed", "cancelled"] as const) {
    const { launch, update, adapter, plans } = fixture();
    await launch();
    equal(plans[0].reuseElevation, true);
    equal(plans[0].primary.elevated, true);
    update(phase, {
      retrySafe: true,
      authorization: "denied",
      ...(phase === "failed"
        ? { failure: { code: "ACCESS_DENIED" as const, stage: "approval" as const } }
        : {}),
    });
    const view = await adapter.status();
    equal(view.state, phase === "failed" ? "Error" : "Disconnected");
    equal(view.retrySafe, true);
    await launch();
    equal(plans.length, 2);
  }
});

test("appends the one-time code verbatim including leading zeros", async () => {
  const { launch, plans } = fixture();
  await launch();
  const args = plans[0].primary.args!;
  equal(args[args.indexOf("--password") + 1], PASSWORD + CODE);
});

test("reports unexpected exit and permits retry without output events", async () => {
  let starts = 0;
  const { adapter, launch, update } = fixture(undefined, {
    start: async () => {
      starts++;
      return { ok: true, correlationId: "operation-1", result: { operationId: "operation-1" } };
    },
  });
  await launch();
  update("failed", {
    retrySafe: true,
    failure: { stage: "runtime", code: "NONZERO_EXIT", exitCode: 7 },
  });
  const result = await adapter.status();
  equal(result.state, "Error");
  match(result.diagnostic!, /exit 7/);
  ok(!JSON.stringify(result).includes(PASSWORD));
  await launch();
  equal(starts, 2);
});

test("a lost start receipt does not drop a pending disconnect or launch twice", async () => {
  const gate = deferred<StartResponse>();
  const { adapter, update, stops } = fixture(undefined, { start: () => gate.promise });
  await adapter.connect({ code: CODE });
  await setImmediate();
  await adapter.disconnect();
  update("running");
  gate.resolve({ ok: false, code: "TIMEOUT", correlationId: "operation-1", error: PASSWORD });
  await setImmediate();
  await adapter.status();
  await setImmediate();
  deepStrictEqual(stops, ["operation-1"]);
});


test("routes follow the requested PPP unit without taking an existing interface", () => {
  const plan = connectionPlan(COMBINED, ["en0", "ppp0", "ppp1", "ppp3"]);
  deepStrictEqual(plan.primary.args?.slice(-2), ["unit", "2"]);
  match(plan.elevationMessage!, /ppp2/);
  const service = plan.primary.args?.at(-3);
  equal(plan.setup![2].args?.[1], "State:/Network/Interface/ppp2/IPv4");
  equal(plan.setup![1].args?.[1], "State:/Network/Service/" + service + "/IPv4");
  ok(connectionPlan(COMBINED, ["ppp0", "ppp1"]).primary.args?.at(-3) !== service);
  const routes = [...plan.setup!, ...plan.cleanup!].filter(s => s.command === "/sbin/route");
  equal(routes.length, 4);
  for (const route of routes) deepStrictEqual(route.args?.slice(-2), ["-interface", "ppp2"]);
  equal(nextPppUnit(["en0"]), 0);
  throws(() => nextPppUnit(Array.from({length: 256}, (_, i) => "ppp" + i)), /No available PPP/);
});

test("PPP readiness timeout stays disconnected and identifies the failed check", async () => {
  const { launch, update, adapter } = fixture();
  await launch();
  update("setup", { stepIndex: 2 });
  const pending = await adapter.status();
  equal(pending.state, "Connecting");
  match(pending.diagnostic!, /PPP interface/);
  update("failed", {failure: {stage: "setup", stepIndex: 2, code: "NONZERO_EXIT", exitCode: 1}, retrySafe: true});
  const failure = await adapter.status();
  equal(failure.state, "Error");
  match(failure.diagnostic!, /PPP interface/);
});

test("PPP service check failure stays separate from interface and route failures", async () => {
  const { launch, update, adapter } = fixture();
  await launch();
  update("setup", { stepIndex: 1 });
  match((await adapter.status()).diagnostic!, /PPP service/);
  update("failed", {failure: {stage: "setup", stepIndex: 1, code: "NONZERO_EXIT", exitCode: 1}, retrySafe: true});
  const failure = await adapter.status();
  equal(failure.state, "Error");
  match(failure.diagnostic!, /PPP service/);
});
