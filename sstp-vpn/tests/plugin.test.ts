import { deepStrictEqual, equal, match, ok } from "node:assert/strict";
import { EventEmitter } from "node:events";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import {
  PluginRegistry,
  resolveRenderOnLoadSource,
  type FDO_SDK,
  type ScopedProcessStatus,
  type ScopedProcessSession,
} from "@anikitenko/fdo-sdk";
import { createConnectionAdapter } from "../features/sstp/connection";
import { SSTP_CONTROL_IDS, SSTP_HANDLERS } from "../features/sstp/contracts";
import { vpnMetadata } from "../metadata";

type Session = ScopedProcessSession;
type Terminal = Awaited<Session["exited"]>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function decodeHtml(text: string): string {
  const entities: Record<string, string> = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
  };
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (full, name: string) => {
    if (name.startsWith("#")) {
      const hex = name[1]?.toLowerCase() === "x";
      return String.fromCodePoint(Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10));
    }
    return entities[name.toLowerCase()] ?? full;
  });
}

class TestEvent {
  readonly type = "click";
  defaultPrevented = false;
  readonly target: TestElement;
  readonly currentTarget: TestElement;

  constructor(element: TestElement) {
    this.target = element;
    this.currentTarget = element;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }

  stopPropagation(): void {}
}

type Listener = (event: TestEvent) => unknown;

class TestElement {
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Set<Listener>>();
  readonly children: Array<TestElement | string> = [];
  readonly dataset: Record<string, string> = {};
  readonly isConnected = true;
  parentElement: TestElement | null = null;

  constructor(readonly tag: string) {}

  get tagName(): string {
    return this.tag.toUpperCase();
  }

  get id(): string {
    return this.getAttribute("id") ?? "";
  }

  get textContent(): string {
    return this.children.map((child) =>
      typeof child === "string" ? child : child.textContent,
    ).join("");
  }

  set textContent(value: string) {
    this.children.splice(0, this.children.length, value);
  }

  append(child: TestElement | string): void {
    this.children.push(child);
    if (child instanceof TestElement) {
      child.parentElement = this;
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  matches(selector: string): boolean {
    const id = /^#([\w-]+)$/.exec(selector);
    if (id) {
      return this.id === id[1];
    }
    const part = /^([\w-]+)?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(selector);
    ok(part, `Unsupported fixture selector ${selector}`);
    const [, tag, attribute, value] = part;
    return (!tag || this.tag === tag.toLowerCase()) &&
      (!attribute || (value === undefined
        ? this.hasAttribute(attribute)
        : this.getAttribute(attribute) === value));
  }

  querySelectorAll(selector: string): TestElement[] {
    const matches: TestElement[] = [];
    for (const child of this.children) {
      if (child instanceof TestElement) {
        if (child.matches(selector)) {
          matches.push(child);
        }
        matches.push(...child.querySelectorAll(selector));
      }
    }
    return matches;
  }

  querySelector(selector: string): TestElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  dispatchClick(): void {
    for (const listener of [...(this.listeners.get("click") ?? [])]) {
      listener(new TestEvent(this));
    }
  }
}

class TestControl extends TestElement {
  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }

  set disabled(value: boolean) {
    if (value) {
      this.setAttribute("disabled", "");
    } else {
      this.removeAttribute("disabled");
    }
  }

  click(): void {
    if (!this.disabled) {
      this.dispatchClick();
    }
  }
}

class TestInput extends TestControl {
  value = "";
}

class TestButton extends TestControl {}

const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

function parseDashboard(html: string) {
  const styles: string[] = [];
  const markup = html.replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (_, css: string) => {
    styles.push(css);
    return "";
  });
  const body = new TestElement("body");
  const documentElement = new TestElement("html");
  documentElement.append(body);
  const stack = [body];

  for (const token of markup.matchAll(/<!--[\s\S]*?-->|<\/?[a-z](?:"[^"]*"|'[^']*'|[^'">])*>|[^<]+/gi)) {
    const raw = token[0];
    if (raw.startsWith("<!--")) {
      continue;
    }
    const tagMatch = /^<(\/?)([\w-]+)\b/.exec(raw);
    const parent = stack[stack.length - 1];
    ok(parent);
    if (!tagMatch) {
      parent.append(decodeHtml(raw));
      continue;
    }

    const tag = tagMatch[2].toLowerCase();
    if (tagMatch[1]) {
      if (!VOID_ELEMENTS.has(tag)) {
        const index = stack.map((element) => element.tag).lastIndexOf(tag);
        if (index > 0) {
          stack.length = index;
        }
      }
      continue;
    }

    const element = tag === "input" ? new TestInput(tag)
      : tag === "button" ? new TestButton(tag)
        : new TestElement(tag);
    const attributes = raw.slice(tagMatch[0].length, -1);
    for (const attribute of attributes.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      element.setAttribute(
        attribute[1].toLowerCase(),
        decodeHtml(attribute[2] ?? attribute[3] ?? attribute[4] ?? ""),
      );
    }
    if (element instanceof TestInput) {
      element.value = element.getAttribute("value") ?? "";
    }
    parent.append(element);
    if (!VOID_ELEMENTS.has(tag) && !raw.endsWith("/>")) {
      stack.push(element);
    }
  }

  const document = {
    body,
    documentElement,
    readyState: "complete",
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (selector: string) => body.querySelector(selector),
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
  };

  const code = document.getElementById(SSTP_CONTROL_IDS.code);
  const connect = document.getElementById(SSTP_CONTROL_IDS.connect);
  const disconnect = document.getElementById(SSTP_CONTROL_IDS.disconnect);
  const status = document.getElementById(SSTP_CONTROL_IDS.status);
  const diagnostics = document.getElementById(SSTP_CONTROL_IDS.diagnostics);
  ok(code instanceof TestInput);
  ok(connect instanceof TestButton);
  ok(disconnect instanceof TestButton);
  ok(status);
  ok(diagnostics);
  return { document, styles, code, connect, disconnect, status, diagnostics };
}

function cssRules(styles: string[]) {
  const rules: Array<{ selector: string; conditions: string[]; declarations: string[] }> = [];
  const stack: typeof rules = [];
  let prelude = "";
  const css = styles.join("\n");
  for (const token of css.matchAll(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()"'\\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')*\)|[{};]|[^{};'"(/]+|./gs)) {
    const value = token[0];
    if (value.startsWith("/*")) {
      continue;
    }
    if (value === "{") {
      const selector = prelude.trim();
      const rule = {
        selector,
        conditions: stack.filter((parent) => parent.selector.startsWith("@media"))
          .map((parent) => parent.selector),
        declarations: [] as string[],
      };
      stack.push(rule);
      if (!selector.startsWith("@")) {
        rules.push(rule);
      }
      prelude = "";
    } else if (value === "}" || value === ";") {
      const property = /^([\w-]+)\s*:/.exec(prelude.trim());
      if (property) {
        stack[stack.length - 1]?.declarations.push(property[1]);
      }
      if (value === "}") {
        stack.pop();
      }
      prelude = "";
    } else {
      prelude += value;
    }
  }
  return rules;
}

function selectsClass(selector: string, element: TestElement): boolean {
  const classes = (element.getAttribute("class") ?? "").split(/\s+/);
  const withoutAttributes = selector.replace(/\[[^\]]*\]/g, "");
  return [...withoutAttributes.matchAll(/\.([\w-]+)/g)]
    .some((match) => classes.includes(match[1]));
}

let entry: Promise<{ plugin: FDO_SDK; hello: string; registrations: number }> | undefined;

function loadEntry() {
  entry ??= (async () => {
    const parentPort = Object.getOwnPropertyDescriptor(process, "parentPort");
    const registerPlugin = PluginRegistry.registerPlugin;
    const instances: FDO_SDK[] = [];
    Object.defineProperty(process, "parentPort", {
      configurable: true,
      value: Object.assign(new EventEmitter(), { postMessage() {} }),
    });
    PluginRegistry.registerPlugin = (plugin: FDO_SDK): void => {
      instances.push(plugin);
    };
    try {
      const { hello } = await import("../index");
      equal(instances.length, 1);
      const [plugin] = instances;
      ok(plugin);
      return { plugin, hello, registrations: instances.length };
    } finally {
      PluginRegistry.registerPlugin = registerPlugin;
      if (parentPort) {
        Object.defineProperty(process, "parentPort", parentPort);
      } else {
        Reflect.deleteProperty(process, "parentPort");
      }
    }
  })();
  return entry;
}

function mockProcesses() {
  const sessions: Array<{
    id: string;
    ready: ReturnType<typeof deferred<void>>;
    exit: ReturnType<typeof deferred<Terminal>>;
  }> = [];
  const stopped: string[] = [];
  const states = new Map<string,ScopedProcessStatus>();
  const result = (id:string) => ({ok:true as const,correlationId:id,result:states.get(id)!});
  let launchGate: Promise<void> | undefined;

  const adapter = createConnectionAdapter({
    getSecret: async (key) => {
      equal(key, "sstpc.password");
      return "synthetic-password";
    },
    list: async () => ({ok:true, correlationId:"list",result:[...states.values()]}),
    status: async id => result(id),
    start: async () => {
      await launchGate;
      const id = `mock-sstpc-${sessions.length + 1}`;
      const ready = deferred<void>();
      const exit = deferred<Terminal>();
      sessions.push({ id, ready, exit });
      states.set(id,{operationId:id,phase:"waiting-ready",revision:1,elapsedMs:1});
      ready.promise.then(()=>states.set(id,{operationId:id,phase:"running",revision:2,elapsedMs:2}));
      const session: Session = {
        sessionId: id,
        exited: exit.promise,
        events: (async function* () {
          const outcome = await Promise.race([
            ready.promise.then(() => "ready" as const),
            exit.promise.then(() => "exit" as const),
          ]);
          if (outcome === "ready") {
            yield {
              type: "output",
              sessionId: id,
              stream: "stdout",
              sequence: 1,
              data: "Connection Established\n",
            };
          }
          await exit.promise;
        })(),
        unsubscribe: async () => {},
      };
      return { ok: true, correlationId: id, result: {operationId:id,session} };
    },
    stop: async (sessionId) => {
      const session = sessions.find(({ id }) => id === sessionId);
      ok(session, `Unknown mock session ${sessionId}`);
      stopped.push(sessionId);
      const result: Terminal = { sessionId, reason: "stopped", exitCode: null, signal: "SIGTERM" };
      session.exit.resolve(result);
      const status:ScopedProcessStatus = {operationId:sessionId,phase:"stopped",revision:3,elapsedMs:3,retrySafe:true};
      states.set(sessionId,status);
      return {ok:true,correlationId:sessionId,result:status};
    },
  });

  return {
    adapter,
    sessions,
    stopped,
    holdLaunch() {
      const gate = deferred<void>();
      launchGate = gate.promise;
      return () => {
        launchGate = undefined;
        gate.resolve();
      };
    },
  };
}

type BackendHandler = (payload: unknown) => unknown;

function wireEntry(plugin: FDO_SDK, adapter: ReturnType<typeof createConnectionAdapter>) {
  const connection = Object.getOwnPropertyDescriptor(plugin, "connection");
  ok(connection && "value" in connection, "Expected the entry's plugin-owned connection adapter");
  const registerHandler = PluginRegistry.registerHandler;
  const handlers = new Map<string, BackendHandler>();

  // Replace the plugin-owned adapter at the fixture boundary to keep the real entry and
  // SDK disposal path while routing process and secret operations to injected mocks.
  Object.defineProperty(plugin, "connection", { ...connection, value: adapter });
  PluginRegistry.registerHandler = (name, handler) => {
    ok(!handlers.has(name), `Duplicate handler ${name}`);
    handlers.set(name, (payload) => Reflect.apply(handler, undefined, [payload]));
  };
  try {
    plugin.init();
    deepStrictEqual([...handlers.keys()].sort(), Object.values(SSTP_HANDLERS).sort());
  } finally {
    PluginRegistry.registerHandler = registerHandler;
  }
  return {
    handlers,
    restore: () => Object.defineProperty(plugin, "connection", connection),
  };
}

let interactive: {
  processes: ReturnType<typeof mockProcesses>;
  wiring: ReturnType<typeof wireEntry>;
} | undefined;

after(async () => {
  if (!entry) {
    return;
  }
  const { plugin } = await entry;
  try {
    await plugin.dispose();
  } finally {
    interactive?.wiring.restore();
  }
});

function mountDashboard(plugin: FDO_SDK, handlers: Map<string, BackendHandler>) {
  const view = parseDashboard(plugin.render());
  const requests: Array<{ handler: string; content: unknown }> = [];
  const timers = new Map<number, () => void>();
  let timerId = 0;
  let cleanedUp = false;
  const schedule = (callback: () => void): number => {
    const id = ++timerId;
    timers.set(id, callback);
    return id;
  };
  const cancel = (id: number): void => {
    timers.delete(id);
  };
  const window = {
    document: view.document,
    createBackendReq: async (
      type: string,
      request: { handler: string; content: unknown },
    ): Promise<unknown> => {
      equal(type, "UI_MESSAGE");
      // Capture the full request in the test realm for strict structural comparison.
      requests.push(structuredClone(request));
      const handler = handlers.get(request.handler);
      ok(handler, `Unexpected UI_MESSAGE handler ${request.handler}`);
      return handler(request.content);
    },
  };
  const source = resolveRenderOnLoadSource(plugin.renderOnLoad());
  const cleanup: unknown = runInNewContext(source, {
    window,
    document: view.document,
    Element: TestElement,
    HTMLElement: TestElement,
    HTMLInputElement: TestInput,
    HTMLButtonElement: TestButton,
    console,
    setTimeout: schedule,
    clearTimeout: cancel,
    setInterval: schedule,
    clearInterval: cancel,
  });
  ok(typeof cleanup === "function", "The mounted action module must supply cleanup");

  return {
    ...view,
    requests,
    timers,
    async poll() {
      const next = timers.entries().next().value;
      ok(next, "Expected a scheduled status poll");
      const [id, callback] = next;
      timers.delete(id);
      callback();
      await setImmediate();
    },
    async cleanup() {
      if (!cleanedUp) {
        cleanedUp = true;
        await cleanup();
      }
    },
  };
}

function interactiveFixture(plugin: FDO_SDK) {
  if (!interactive) {
    const processes = mockProcesses();
    interactive = { processes, wiring: wireEntry(plugin, processes.adapter) };
  }
  return {
    processes: interactive.processes,
    view: mountDashboard(plugin, interactive.wiring.handlers),
  };
}

test("renders the responsive SSTP dashboard with accessible connection controls", async () => {
  const { plugin } = await loadEntry();
  const { document, styles, code, connect, disconnect, status, diagnostics } =
    parseDashboard(plugin.render());

  const heading = document.querySelector("h1");
  ok(heading);
  match(heading.textContent.trim(), /\bSSTP\b/i);
  const label = document.querySelector(`label[for="${SSTP_CONTROL_IDS.code}"]`);
  ok(label, "The code input must have an associated label");
  match(label.textContent.trim(), /one[\s-]+time\s+code/i);
  equal(code.value, "");
  ok(code.getAttribute("type") !== "number", "Codes must preserve leading zeros");
  equal(connect.getAttribute("type"), "button");
  equal(connect.textContent.trim(), "Connect");
  equal(disconnect.getAttribute("type"), "button");
  equal(disconnect.textContent.trim(), "Disconnect");
  equal(status.getAttribute("role"), "status");
  equal(status.textContent.trim(), "Disconnected");
  equal(status.getAttribute("data-state"), "Disconnected");
  ok(diagnostics !== status);
  equal(diagnostics.textContent.trim(), "");

  const rules = cssRules(styles);
  const dashboard = [heading.parentElement, document.querySelector("main")];
  const styledDashboard = dashboard.filter((element): element is TestElement => element !== null);
  ok(styledDashboard.some((element) =>
    rules.some((rule) => selectsClass(rule.selector, element) && rule.declarations.length > 0),
  ), "The deployed dashboard must emit styles for its layout");

  for (const control of [code, connect, disconnect]) {
    ok(rules.some((rule) =>
      selectsClass(rule.selector, control) && /:focus-visible\b/.test(rule.selector) &&
      rule.declarations.some((property) => /^(?:outline(?:-|$)|box-shadow$)/.test(property)),
    ), `Missing a visible keyboard focus rule for ${control.id}`);
  }

  const layoutElements = document.querySelectorAll("[class]");
  ok(rules.some((rule) =>
    rule.conditions.some((condition) => /\bmax-width\s*:|\bwidth\s*<=/.test(condition)) &&
    layoutElements.some((element) => selectsClass(rule.selector, element)) &&
    rule.declarations.some((property) =>
      /^(?:grid|flex|gap|padding|margin|width|font-size)/.test(property),
    ),
  ), "The deployed stylesheet must adapt the dashboard at narrow widths");
  ok(rules.some((rule) =>
    rule.conditions.some((condition) => /prefers-reduced-motion\s*:\s*reduce/.test(condition)) &&
    layoutElements.some((element) => selectsClass(rule.selector, element)) &&
    rule.declarations.some((property) => /^(?:animation|transition)/.test(property)),
  ), "The deployed stylesheet must emit a reduced-motion override");
});

test("clears the one-time code and submits a fresh code on reconnect", async () => {
  const { plugin } = await loadEntry();
  const { view, processes } = interactiveFixture(plugin);
  const releaseLaunch = processes.holdLaunch();
  const connectionRequests = () =>
    view.requests.filter(({ handler }) => handler === SSTP_HANDLERS.connect);
  try {
    await setImmediate();
    equal(view.connect.listenerCount("click"), 1);
    equal(view.connect.disabled, false);
    view.code.value = "001234";
    view.connect.click();
    equal(view.code.value, "");
    equal(view.connect.disabled, true);
    view.connect.dispatchClick();
    deepStrictEqual(connectionRequests(), [
      { handler: SSTP_HANDLERS.connect, content: { code: "001234" } },
    ]);
    equal(view.status.textContent, "Connecting");

    releaseLaunch();
    await setImmediate();
    equal(view.disconnect.disabled, false);
    view.disconnect.click();
    await setImmediate();
    equal(view.status.textContent, "Disconnecting");
    await view.poll();
    equal(view.status.textContent, "Disconnected");
    equal(view.code.disabled, false);

    view.code.value = "007890";
    view.connect.click();
    await setImmediate();
    equal(view.code.value, "");
    deepStrictEqual(connectionRequests(), [
      { handler: SSTP_HANDLERS.connect, content: { code: "001234" } },
      { handler: SSTP_HANDLERS.connect, content: { code: "007890" } },
    ]);
    equal(view.status.textContent, "Connecting");
  } finally {
    releaseLaunch();
    try {
      await view.cleanup();
    } finally {
      await processes.adapter.disconnect({});
    }
  }
});

test("dispatches disconnect and cleans up the active session and polling", async () => {
  const { plugin } = await loadEntry();
  const { view, processes } = interactiveFixture(plugin);
  const initialStopped = processes.stopped.length;
  try {
    await setImmediate();
    deepStrictEqual(view.requests[0], { handler: SSTP_HANDLERS.status, content: {} });
    equal(view.status.textContent, "Disconnected");

    view.code.value = "000011";
    view.connect.click();
    await setImmediate();
    const first = processes.sessions.at(-1);
    ok(first);
    equal(view.status.textContent, "Connecting");
    first.ready.resolve();
    await setImmediate();
    await view.poll();
    equal(view.status.textContent, "Connected");
    equal(view.status.getAttribute("data-state"), "Connected");

    view.disconnect.click();
    await setImmediate();
    equal(view.status.textContent, "Disconnecting");
    deepStrictEqual(view.requests.at(-1), { handler: SSTP_HANDLERS.disconnect, content: {} });
    deepStrictEqual(processes.stopped.slice(initialStopped), [first.id]);
    equal((await first.exit.promise).reason, "stopped");
    await view.poll();
    equal(view.status.textContent, "Disconnected");

    view.code.value = "000022";
    view.connect.click();
    await setImmediate();
    const second = processes.sessions.at(-1);
    ok(second);
    ok(second.id !== first.id);
    second.ready.resolve();
    await setImmediate();
    await view.poll();
    equal(view.status.textContent, "Connected");
    equal(view.disconnect.disabled, false);
    equal(view.disconnect.listenerCount("click"), 1);
    ok(view.timers.size > 0);

    await view.cleanup();
    equal(view.timers.size, 0);
    equal(view.connect.listenerCount("click"), 0);
    equal(view.disconnect.listenerCount("click"), 0);
    const requestCount = view.requests.length;
    view.disconnect.click();
    view.connect.dispatchClick();
    await setImmediate();
    equal(view.requests.length, requestCount);
    equal(view.timers.size, 0);
    deepStrictEqual(processes.stopped.slice(initialStopped), [first.id]);

    await plugin.dispose();
    deepStrictEqual(processes.stopped.slice(initialStopped), [first.id, second.id]);
    equal((await second.exit.promise).reason, "stopped");
  } finally {
    try {
      await view.cleanup();
    } finally {
      await plugin.dispose();
    }
  }
});

test("preserves hello and registers the plugin with dedicated metadata", async () => {
  const { plugin, hello, registrations } = await loadEntry();
  equal(hello, "sstp-vpn");
  equal(registrations, 1);
  ok("metadata" in plugin);
  equal(plugin.metadata, vpnMetadata);
  equal(vpnMetadata.name, "SSTP VPN");
  equal(vpnMetadata.version, "1.0.0");
  equal(vpnMetadata.author, "AleXvWaN");
});
