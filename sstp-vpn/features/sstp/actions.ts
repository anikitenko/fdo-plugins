import { defineRenderOnLoadActions } from "@anikitenko/fdo-sdk";
import { SSTP_CONTROL_IDS } from "./contracts";
import type { ConnectionSnapshot } from "./contracts";

export function renderVpnActions() {
  return defineRenderOnLoadActions({
    lifecycleKey: "sstp.dashboard",
    strict: true,
    bindings: [
      {
        selector: `#${SSTP_CONTROL_IDS.connect}`,
        event: "click",
        handler: "changeConnection",
        required: true,
      },
      {
        selector: `#${SSTP_CONTROL_IDS.disconnect}`,
        event: "click",
        handler: "changeConnection",
        required: true,
      },
    ],
    setup: () => {
      const code = document.getElementById("sstp-code");
      const connect = document.getElementById("sstp-connect");
      const disconnect = document.getElementById("sstp-disconnect");
      const status = document.getElementById("sstp-status");
      const diagnostics = document.getElementById("sstp-diagnostics");

      if (
        !(code instanceof Element) || !("value" in code) ||
        !("disabled" in code) ||
        !(connect instanceof Element) || !("disabled" in connect) ||
        !(disconnect instanceof Element) || !("disabled" in disconnect) ||
        !(status instanceof Element) || !(diagnostics instanceof Element)
      ) {
        throw new Error("The SSTP dashboard controls are unavailable.");
      }

      code.disabled = true;
      connect.disabled = true;
      let backoff = 500;
      let disposed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const revision = Number(status.getAttribute("data-sstp-revision") ?? "0");
      status.setAttribute("data-sstp-revision", String(revision + 1));
      status.setAttribute("data-sstp-active", "true");
      status.setAttribute("data-sstp-pending", "false");

      const output = document.getElementById("sstp-output");
      const count = document.getElementById("sstp-line-count");
      const streams = ["All", "stdout", "stderr"];
      let selected = "All";
      let lines: NonNullable<ConnectionSnapshot["output"]> = [];
      const renderOutput = () => {
        if (!output || !count) return;
        const visible = lines.filter(line => selected === "All" || selected === line.stream);
        const text = visible.map(line => line.time + "  " + line.stream + "  " + line.text).join("\n")
          || (lines.length ? "No " + selected + " lines." : "Waiting for output…");
        if (text !== output.textContent) {
          const follow = output.scrollHeight - output.clientHeight - output.scrollTop < 24;
          output.textContent = text;
          if (follow) output.scrollTop = output.scrollHeight;
        }
        count.textContent = visible.length + (visible.length === 1 ? " line" : " lines");
      };
      const filters = streams.map(stream => {
        const button = document.getElementById("sstp-filter-" + stream);
        const select = () => {
          selected = stream;
          for (const name of streams) {
            document.getElementById("sstp-filter-" + name)?.setAttribute("aria-pressed", String(name === selected));
          }
          renderOutput();
        };
        button?.addEventListener("click", select);
        return () => button?.removeEventListener("click", select);
      });

      const display = (snapshot: ConnectionSnapshot) => {
        const { state } = snapshot;
        const diagnostic = snapshot.diagnostic ?? "";
        if (status.textContent !== state) {
          status.textContent = state;
        }
        if (diagnostics.textContent !== diagnostic) {
          diagnostics.textContent = diagnostic;
        }
        status.setAttribute("data-state", state);
        diagnostics.setAttribute("data-state", state);
        const canConnect = state === "Disconnected" || (state === "Error" && snapshot.retrySafe === true);
        code.disabled = !canConnect;
        connect.disabled = !canConnect;
        disconnect.disabled = state !== "Connecting" && state !== "Connected";
      };

      const poll = async (): Promise<void> => {
        if (disposed) {
          return;
        }

        try {
          if (status.getAttribute("data-sstp-pending") === "true") {
            return;
          }

          const requestRevision = status.getAttribute("data-sstp-revision");
          let response: unknown;
          try {
            response = await window.createBackendReq("UI_MESSAGE", {
              handler: "sstp.status",
              content: {},
            });
          } catch {
            // A rejected RPC is handled like any unavailable status response.
          }

          if (disposed || status.getAttribute("data-sstp-revision") !== requestRevision) {
            return;
          }

          // This callback is serialized by the SDK and cannot close over imports.
          const diagnostic = typeof response === "object" && response !== null &&
            "diagnostic" in response ? response.diagnostic : "";
          if (
            typeof response === "object" && response !== null && !Array.isArray(response) &&
            Object.prototype.hasOwnProperty.call(response, "state") && "state" in response &&
            (response.state === "Disconnected" || response.state === "Connecting" ||
              response.state === "Disconnecting" || response.state === "Connected" || response.state === "Error") &&
            typeof diagnostic === "string"
          ) {
            if ("output" in response && Array.isArray(response.output)) {
              lines = response.output.slice(-120).filter(line => line &&
                (line.stream === "stdout" || line.stream === "stderr") &&
                typeof line.time === "string" && typeof line.text === "string");
              renderOutput();
            }
            const recovering = "recovering" in response && response.recovering === true;
            backoff = recovering ? Math.min(15000,backoff * 2) : 500;
            display({ state: response.state, diagnostic, retrySafe:"retrySafe" in response && response.retrySafe === true });
          } else {
            backoff = Math.min(15000,backoff * 2);
            display({ state: "Error", diagnostic: "Waiting for FDO to confirm the tunnel status…" });
          }
        } finally {
          if (!disposed) {
            timer = setTimeout(() => {
              void poll();
            }, backoff);
          }
        }
      };

      void poll();

      return () => {
        disposed = true;
        filters.forEach(remove => remove());
        lines = [];
        status.setAttribute("data-sstp-active", "false");
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        code.value = "";
      };
    },
    handlers: {
      changeConnection: async ({ element, document, window }) => {
        const code = document.getElementById("sstp-code");
        const connect = document.getElementById("sstp-connect");
        const disconnect = document.getElementById("sstp-disconnect");
        const status = document.getElementById("sstp-status");
        const diagnostics = document.getElementById("sstp-diagnostics");

        if (
          !(code instanceof Element) || !("value" in code) ||
          !("disabled" in code) ||
          !(connect instanceof Element) || !("disabled" in connect) ||
          !(disconnect instanceof Element) || !("disabled" in disconnect) ||
          !(status instanceof Element) || !(diagnostics instanceof Element) ||
          status.getAttribute("data-sstp-active") !== "true" ||
          status.getAttribute("data-sstp-pending") === "true"
        ) {
          return;
        }

        const connecting = element === connect;
        if (connecting ? connect.disabled : element !== disconnect || disconnect.disabled) {
          return;
        }

        const enteredCode = connecting && typeof code.value === "string" ? code.value : "";
        if (connecting && (enteredCode.length === 0 || enteredCode.includes("\0"))) {
          diagnostics.textContent = "Enter a fresh one-time code.";
          return;
        }

        // Invalidate status reads started before this command.
        const revision = String(Number(status.getAttribute("data-sstp-revision") ?? "0") + 1);
        status.setAttribute("data-sstp-revision", revision);
        status.setAttribute("data-sstp-pending", "true");
        code.disabled = true;
        connect.disabled = true;
        disconnect.disabled = true;

        const progress = connecting ? "Connecting" : "Disconnecting";
        status.textContent = progress;
        status.setAttribute("data-state", progress);
        diagnostics.textContent = "";
        diagnostics.setAttribute("data-state", progress);

        let response: unknown;
        try {
          if (connecting) {
            code.value = "";
            const output = document.getElementById("sstp-output");
            if (output) output.textContent = "Waiting for output…";
            response = await window.createBackendReq("UI_MESSAGE", {
              handler: "sstp.connect",
              content: { code: enteredCode },
            });
          } else {
            response = await window.createBackendReq("UI_MESSAGE", {
              handler: "sstp.disconnect",
              content: {},
            });
          }
        } catch {
          // Do not render raw transport errors.
        }

        if (
          status.getAttribute("data-sstp-active") !== "true" ||
          status.getAttribute("data-sstp-revision") !== revision
        ) {
          return;
        }

        let snapshot: ConnectionSnapshot = {
          state: "Error",
          diagnostic: connecting
            ? "Could not confirm the connection request."
            : "Could not confirm the disconnect request.",
        };

        const diagnostic = typeof response === "object" && response !== null &&
          "diagnostic" in response ? response.diagnostic : "";
        if (
          typeof response === "object" && response !== null && !Array.isArray(response) &&
          Object.prototype.hasOwnProperty.call(response, "state") && "state" in response &&
          (response.state === "Disconnected" || response.state === "Connecting" ||
            response.state === "Disconnecting" || response.state === "Connected" || response.state === "Error") &&
          typeof diagnostic === "string"
        ) {
          snapshot = { state: response.state, diagnostic, retrySafe:"retrySafe" in response && response.retrySafe === true };
        }

        const { state } = snapshot;
        status.textContent = state;
        status.setAttribute("data-state", state);
        diagnostics.textContent = snapshot.diagnostic ?? "";
        diagnostics.setAttribute("data-state", state);

        const canConnect = state === "Disconnected" || (state === "Error" && snapshot.retrySafe === true);
        code.disabled = !canConnect;
        connect.disabled = !canConnect;
        disconnect.disabled = state !== "Connecting" && state !== "Connected";
        status.setAttribute("data-sstp-pending", "false");
      },
    },
  });
}
