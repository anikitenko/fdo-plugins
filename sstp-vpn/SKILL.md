# Plugin development guide


## Purpose
Provide a responsive SSTP VPN dashboard in FDO Desktop on macOS. Start the configured Homebrew sstpc client with administrator authorization, append a fresh one-time code to the stored password for each connection, and keep the tunnel supervised until it stops.

## Modules
- /config.ts holds the local endpoint, username and two routes. Keep credentials in FDO.
- /SKILL.md: Document the VPN workflow, module boundaries, shared UI contracts, SDK conventions, and acceptance test identities.
- /metadata.ts: Export metadata for SSTP VPN version 1.0.0 by AleXvWaN with the shield icon and a desktop SSTP connection description.
- /package.json: Preserve package identity and entry conventions, supply required metadata and compatibility, and record the desktop CLI requirement.
- /features/sstp/contracts.ts: Define shared handler names, control IDs, request and response types, and runtime guards for connection snapshots.
- /features/sstp/output.ts handles stdout and stderr separately, redacts credentials and limits console history to the last 120 lines. Render filtered lines as text only and never persist them.
- /features/sstp/network.ts: Build one immutable operation plan with the tunnel, routes and DNS steps.
- /features/sstp/connection.ts: Supervise elevated sstpc sessions through injectable SDK dependencies, composing credentials, tracking readiness and exit, and stopping sessions on disconnect or disposal.
- /styles.css: Style the responsive VPN dashboard, including typography, controls, connection states, diagnostics, keyboard focus, and reduced-motion behavior.
- /render.tsx: Compose the styled SDK DOM view for connection status, the one-time code field, connection controls, and diagnostics.
- /features/sstp/actions.ts: Bind Connect and Disconnect through strict SDK actions, validate status responses, clear the one-time code, and clean up status polling.
- /index.ts: Preserve the hello export, instantiate the SDK plugin once, delegate metadata and rendering, declare capabilities, register handlers, and wire disposal.
- /tests/connection.test.ts: Exercise the production connection adapter with injected SDK mocks and synthetic credentials across launch, authorization, readiness, exit, and reconnect scenarios.
- /tests/plugin.test.ts: Exercise the registered entry and rendered controls with SDK and VM fixtures, checking emitted styles, click dispatch, code clearing, and cleanup.

## Conventions
- Use SDK 1.12.0 and the Core operations broker. Declare system.process.session.elevated and system.process.scope.sstp-network. Request reuseElevation on one plan. Enable approval reuse in each scope and keep administrator credentials out of the plugin.
- Submit requestScopedProcessOperationStart once. Read getScopedProcessOperationStatus and reconcile via listScopedProcessOperations before retrying. Disconnect sends requestScopedProcessOperationStop with the operation ID. Wait for the terminal phase and a safe outcome before allowing a new connection.
- The host owns readyWhen, setup and cleanup. Set ifSetupSucceeded on the matching delete commands. Only route deletes may ignore a normal nonzero exit. Never start separate elevated commands during disconnect.
- Run on FDO Desktop on macOS using /opt/homebrew/sbin/sstpc and the dedicated host-configured sstpc scope. Declare process start, exec, elevated start, and sstpc scope capabilities on the public plugin instance. Set payload.cwd to /tmp, the configured working directory for this scope. Start with literal arguments, host-managed elevation, and a short VPN-specific authorization message. Omit environment overrides and a launch timeout.
- Read the provisioned sstpc.password Secret String in the backend with secrets.use and secrets.get. If it is missing, direct the user to FDO credential settings. Treat the one-time code as text and preserve leading zeros. Append it directly to the password at launch and pass the combined value through the requested --password argument. Keep the stored password, combined credential, and full arguments out of UI responses, diagnostics, approval text, logs, and persistent state. Clear the code field after use.
- Use sstp.connect with a payload containing the string field code, and sstp.disconnect and sstp.status with empty object payloads. All three return a validated connection snapshot with state set to Disconnected, Connecting, Connected, Disconnecting, or Error, plus a sanitized diagnostic string when applicable. Return invalid requests and expected failures as application data. Use sstp-code, sstp-connect, sstp-disconnect, sstp-status, and sstp-diagnostics as the shared control and display IDs.
- Keep a spawned session in Connecting until the first complete stdout or stderr line reports Connection Established, optionally prefixed by sstpc[PID]:. Buffer partial lines per stream and clear the affected buffer on a gap. Handle missing output events while keeping exit monitoring and Stop available. Report unexpected exits with sanitized exit code and signal, and present authorization cancellation and launch failures as recoverable outcomes.
- Choose a free PPP unit before approval, pass it to pppd and bind both route additions and deletions to the same pppN interface. Generate a fresh serviceid UUID for pppd on each connection. After the first readiness marker, run unprivileged /bin/sleep 2 in sstp-ppp-delay and require both State:/Network/Service/<serviceid>/IPv4 and State:/Network/Interface/pppN/IPv4 (up to 15 seconds each) with unprivileged /usr/sbin/scutil -w in the sstp-ppp-ready scope. Then add the two configured networks with -interface, flush DNS and signal mDNSResponder before setting Connected. The routes are setup steps 3 and 4 after readiness at indices 0 through 2. Use a separate plugin-specific sstp-network scope allowing /sbin/route, /usr/bin/dscacheutil and /usr/bin/killall with the inherited FDO working directory. The tunnel and the readiness check use an explicit working directory of /tmp. Use literal arguments and one developer explanation for the entire plan.
- On session end, disconnect or setup failure, enter Disconnecting and remove only routes added by this session. Ignore nonzero delete exit codes. Always attempt both DNS refresh steps after cleanup. Keep the original failure diagnostic.
- Prevent duplicate launches in the UI and backend. Stop the owned session on Disconnect or plugin disposal, and preserve SDK cleanup. Keep UI actions self-contained and serialized through strict SDK bindings. Dispose of status polling when the view unmounts.
- Render accessible HTML strings through SDK DOM helpers, including a labeled text input and non-submitting buttons. Register class-first stylesheet entries on the DOM used to compose the deployed view. Keep status text readable at narrow widths and provide keyboard focus styling and reduced-motion support.
- Use injected SDK calls, synthetic credentials, and a fresh mock session for each successful start. Exercise the registered entry and click bindings through SDK fixtures. Keep tests independent of live endpoints and privileged execution.

## Plugin package.json
Plugin /package.json is the source manifest. Edit only fields required by the task. Preserve unrelated metadata and existing local tooling. A SKILL.md fingerprint update alone requires no package edit.
For a new plugin use the FDO scaffold: name, source (index.ts), main (dist/index.cjs), and fdo.compatibility from the installed host. Keep entry paths inside the plugin. Preserve existing entries unless changing the entry is requested. Optional version must match plugin metadata. Keep author, description, fdo.displayName, fdo.icon and fdo.category consistent with the plugin.
Preserve declared FDO/SDK/API ranges and required features. Declare necessary deployment tools under fdo.deployment using the host catalog. Use fdo.publishing.omitPackageFields only for supported export cleanup. Declare plugin capabilities in source and obtain grants through the host.
Only declare needed host-provided packages in dependencies, devDependencies, peerDependencies: @anikitenko/fdo-sdk, react, react-dom. Use a numeric x.y.z version, optionally with a prerelease and ^ or ~. Do not add third-party packages, latest, wildcards, Git/URL/file/workspace references or npm aliases. Use the injected frontend libraries without npm dependencies.
Never introduce or rewrite these fields in an AI plugin edit: scripts, bin, exports, optionalDependencies, bundledDependencies, bundleDependencies, overrides, resolutions. This includes npm start, build, test, preinstall and postinstall scripts. Use FDO compile/test tooling. Do not add credentials, grants or SDK fingerprints to the manifest. Leave host, installed SDK and generated export manifests outside the plugin edit.

## Verified SDK examples
### validated-handler
~~~typescript
import {PluginRegistry} from "@anikitenko/fdo-sdk";
PluginRegistry.registerHandler("example.inspect", (data: unknown) => {
  if (!data || typeof data !== "object" || !("input" in data) || typeof data.input !== "string") {
    return {valid: false, message: "Provide text input."};
  }
  return {valid: true, length: data.input.length};
});
~~~

### dom-text
~~~typescript
import {DOMText} from "@anikitenko/fdo-sdk";
const text = new DOMText();
export const label = text.createSpanText("Example", {});
~~~

### dom-style-map
~~~typescript
import {DOM} from "@anikitenko/fdo-sdk";
export function renderExample(): string {
  const dom = new DOM();
  const panelStyle: Record<string, string> = {padding: "1rem"};
  const panelClass = dom.createClassFromStyle(panelStyle);
  const html = dom.createElement("div", {class: panelClass}, "Example");
  return dom.renderHTML(html);
}
~~~

## Acceptance criteria
The following checks cover the requested workflow.
<!-- fdo-acceptance -->
~~~json
[
  {
    "id": "responsive-dashboard",
    "description": "Render the registered dashboard and verify that it shows a labeled one-time code field, Connect and Disconnect buttons, connection status, and diagnostics. Verify that the deployed render emits dashboard, narrow-layout, keyboard focus, and reduced-motion styles.",
    "testFile": "/tests/plugin.test.ts",
    "testName": "renders the responsive SSTP dashboard with accessible connection controls"
  },
  {
    "id": "exact-command",
    "description": "Connect through the production adapter with synthetic credentials and a mocked process service. Assert that the executable is /opt/homebrew/sbin/sstpc and that the literal argument array matches the complete requested invocation in order, including the username, synthetic combined credential, full endpoint, and every option.",
    "testFile": "/tests/connection.test.ts",
    "testName": "starts sstpc with the exact endpoint and requested arguments"
  },
  {
    "id": "elevated-start",
    "description": "Assert that the production adapter requests host-managed administrator authorization through the dedicated sstpc scope. Simulate denied and cancelled authorization and verify that a subsequent connection attempt can start a new session.",
    "testFile": "/tests/connection.test.ts",
    "testName": "requests elevated start and recovers from denied or cancelled authorization"
  },
  {
    "id": "secure-password",
    "description": "Verify that the backend reads sstpc.password from plugin secret storage. Simulate a missing secret and assert that the response directs the user to credential settings and the launcher receives no request. With a provisioned synthetic secret, inject output containing both the stored password and combined credential and verify that neither value appears in diagnostics or status responses.",
    "testFile": "/tests/connection.test.ts",
    "testName": "reads the provisioned password and redacts credential values"
  },
  {
    "id": "code-suffix",
    "description": "Connect with a synthetic stored password and a text code beginning with zero. Assert that the value following --password is exactly the stored password immediately followed by the original code text.",
    "testFile": "/tests/connection.test.ts",
    "testName": "appends the one-time code verbatim including leading zeros"
  },
  {
    "id": "fresh-code",
    "description": "Dispatch Connect through the rendered button and verify that repeated clicks while the request is pending dispatch a single request. Verify that the code field clears after use. Disconnect, enter a different code, and assert that the next Connect request carries the new code.",
    "testFile": "/tests/plugin.test.ts",
    "testName": "clears the one-time code and submits a fresh code on reconnect"
  },
  {
    "id": "persistent-session",
    "description": "Confirm that the host owns readiness and setup. Split and repeated console messages must never launch additional commands or make the interface report Connected before the host reports running.",
    "testFile": "/tests/connection.test.ts",
    "testName": "keeps each SSTP session running until stopped after plain or PID-prefixed readiness"
  },
  {
    "id": "unexpected-exit",
    "description": "Simulate an unexpected process exit with output events absent. Verify that the returned state becomes Error, the diagnostic reports the exit code and signal without exposing credentials, and a subsequent Connect request can start a fresh session.",
    "testFile": "/tests/connection.test.ts",
    "testName": "reports unexpected exit and permits retry without output events"
  },
  {
    "id": "disconnect-and-cleanup",
    "description": "Connect and disconnect through the rendered controls and verify that the owned session stops and the displayed status updates. Connect again, run view cleanup and plugin disposal, and verify that status polling ends and the new session stops.",
    "testFile": "/tests/plugin.test.ts",
    "testName": "dispatches disconnect and cleans up the active session and polling"
  },
  {
    "id": "entry-metadata",
    "description": "Import the entry and verify that it still exports hello and registers exactly one plugin. Assert that the registered instance exposes the metadata exported by the dedicated module, including SSTP VPN, version 1.0.0, and author AleXvWaN.",
    "testFile": "/tests/plugin.test.ts",
    "testName": "preserves hello and registers the plugin with dedicated metadata"
  },
  {
    "id": "single-operation",
    "description": "Stop the same operation once and wait for host cleanup and release before permitting reconnect.",
    "testFile": "/tests/connection.test.ts",
    "testName": "disconnect acknowledges once and stays busy through cleanup and release"
  }
]
~~~
