import { endpoint } from "./config";
import { DOM, DOMInput } from "@anikitenko/fdo-sdk";
import {
  SSTP_CONTROL_IDS,
  type ConnectionState,
} from "./features/sstp/contracts";
import css from "./styles.css";

export function renderVpnView(): string {
  const initialState: ConnectionState = "Disconnected";
  const dom = new DOM();
  const codeInput = new DOMInput(
    SSTP_CONTROL_IDS.code,
    { style: css.field },
    {
      autocomplete: "off",
      autocapitalize: "none",
      spellcheck: "false",
    },
  );

  dom.collectStylesFrom(codeInput);

  const palette = dom.createClassFromStyle(css.palette);
  const shell = dom.createClassFromStyle(css.shell);
  const dashboard = dom.createClassFromStyle(css.dashboard);
  const header = dom.createClassFromStyle(css.header);
  const title = dom.createClassFromStyle(css.title);
  const subtitle = dom.createClassFromStyle(css.subtitle);
  const panel = dom.createClassFromStyle(css.panel);
  const connection = dom.createClassFromStyle(css.connection);
  const statusRow = dom.createClassFromStyle(css.statusRow);
  const sectionTitle = dom.createClassFromStyle(css.sectionTitle);
  const status = dom.createClassFromStyle(css.status);
  const controls = dom.createClassFromStyle(css.controls);
  const fieldGroup = dom.createClassFromStyle(css.fieldGroup);
  const label = dom.createClassFromStyle(css.label);
  const actions = dom.createClassFromStyle(css.actions);
  const action = dom.createClassFromStyle(css.action);
  const diagnostics = dom.createClassFromStyle(css.diagnostics);

  const heading = dom.createElement(
    "header",
    { class: header },
    dom.createElement("h1", { class: title }, "SSTP VPN"),
    dom.createElement("p", { class: subtitle }, endpoint),
  );

  const tunnelStatus = dom.createElement(
    "div",
    { class: statusRow },
    dom.createElement("h2", { class: sectionTitle }, "Tunnel status"),
    dom.createElement(
      "span",
      {
        id: SSTP_CONTROL_IDS.status,
        class: status,
        "data-state": initialState,
        role: "status",
        "aria-atomic": "true",
      },
      initialState,
    ),
  );

  const codeField = dom.createElement(
    "div",
    { class: fieldGroup },
    dom.createElement(
      "label",
      { class: label, for: SSTP_CONTROL_IDS.code },
      "One-time code",
    ),
    codeInput.createInput("text"),
  );

  const connectionActions = dom.createElement(
    "div",
    { class: actions },
    dom.createElement(
      "button",
      {
        id: SSTP_CONTROL_IDS.connect,
        class: `pure-button pure-button-primary ${action}`,
        type: "button",
        "data-variant": "primary",
      },
      "Connect",
    ),
    dom.createElement(
      "button",
      {
        id: SSTP_CONTROL_IDS.disconnect,
        class: `pure-button ${action}`,
        type: "button",
        disabled: true,
      },
      "Disconnect",
    ),
  );

  const connectionPanel = dom.createElement(
    "section",
    { class: `${panel} ${connection}`, "aria-label": "VPN connection" },
    tunnelStatus,
    dom.createElement(
      "div",
      { class: `pure-form pure-form-stacked ${controls}` },
      codeField,
      connectionActions,
    ),
    dom.createElement(
      "p",
      {
        id: SSTP_CONTROL_IDS.diagnostics,
        class: diagnostics,
        "data-state": initialState,
        "aria-live": "polite",
        "aria-atomic": "true",
      },
      "",
    ),
  );

  const streamButton = dom.createClassFromStyle(css.streamButton);
  const outputPanel = dom.createElement(
    "section", {class: dom.createClassFromStyle(css.outputPanel), "aria-label": "Process output"},
    dom.createElement("div", {class: dom.createClassFromStyle(css.outputHeader)},
      dom.createElement("h2", {class: sectionTitle}, "Process output"),
      dom.createElement("div", {class: dom.createClassFromStyle(css.filters), role: "group", "aria-label": "Filter output"},
        ...["All", "stdout", "stderr"].map((stream) => dom.createElement("button", {
          type: "button", class: streamButton, id: "sstp-filter-" + stream,
          "aria-pressed": String(stream === "All"),
        }, stream)),
      ),
    ),
    dom.createElement("pre", {id: "sstp-output", class: dom.createClassFromStyle(css.output),
      role: "log", "aria-live": "off", "aria-label": "Live sstpc output", tabindex: "0"}, "Waiting for output…"),
    dom.createElement("div", {class: dom.createClassFromStyle(css.outputFoot)},
      dom.createElement("span", {id: "sstp-line-count"}, "0 lines"),
      dom.createElement("span", {}, "Last 120 lines · Cleared on reconnect"),
    ),
  );

  return dom.renderHTML(
    dom.createElement(
      "main",
      { class: `${palette} ${shell}` },
      dom.createElement("div", { class: dashboard }, heading, connectionPanel, outputPanel),
    ),
  );
}
