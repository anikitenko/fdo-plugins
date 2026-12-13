import {
  FDO_SDK,
  PluginRegistry,
  requestScopedProcessOperationStart,
  requestScopedProcessOperationStop,
  getScopedProcessOperationStatus,
  listScopedProcessOperations,
  type PluginCapability,
  type PluginMetadata,
  type RenderOnLoadOutput,
} from "@anikitenko/fdo-sdk";
import { renderVpnActions } from "./features/sstp/actions";
import { createConnectionAdapter } from "./features/sstp/connection";
import { SSTP_HANDLERS } from "./features/sstp/contracts";
import { vpnMetadata } from "./metadata";
import { renderVpnView } from "./render";

export const hello = "sstp-vpn";

class SstpVpnPlugin extends FDO_SDK {
  private readonly connection = createConnectionAdapter({
    getSecret: (key) => this.secrets.get(key),
    start: requestScopedProcessOperationStart,
    stop: requestScopedProcessOperationStop,
    status: getScopedProcessOperationStatus,
    list: listScopedProcessOperations,
  });

  get metadata(): PluginMetadata {
    return vpnMetadata;
  }

  declareCapabilities(): PluginCapability[] {
    return [
      "system.process.start",
      "system.process.exec",
      "system.process.scope.sstpc",
      "system.process.scope.sstp-network",
      "system.process.scope.sstp-ppp-ready",
      "system.process.scope.sstp-ppp-delay",
      "system.process.start.elevated",
      "system.process.session.elevated",
      "secrets.use",
      "secrets.get",
    ];
  }

  init(): void {
    this.onDispose(() => this.connection.dispose());

    PluginRegistry.registerHandler(SSTP_HANDLERS.connect, (payload: unknown) =>
      this.connection.connect(payload),
    );
    PluginRegistry.registerHandler(SSTP_HANDLERS.disconnect, (payload: unknown) =>
      this.connection.disconnect(payload),
    );
    PluginRegistry.registerHandler(SSTP_HANDLERS.status, (payload: unknown) =>
      this.connection.status(payload),
    );
  }

  render(): string {
    return renderVpnView();
  }

  renderOnLoad(): RenderOnLoadOutput {
    return renderVpnActions();
  }
}

new SstpVpnPlugin();
