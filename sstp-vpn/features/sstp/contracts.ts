import type {OutputLine} from "./output";
export const SSTP_HANDLERS = {
  connect: "sstp.connect",
  disconnect: "sstp.disconnect",
  status: "sstp.status",
} as const;

export const SSTP_CONTROL_IDS = {
  code: "sstp-code",
  connect: "sstp-connect",
  disconnect: "sstp-disconnect",
  status: "sstp-status",
  diagnostics: "sstp-diagnostics",
} as const;

export interface ConnectRequest {
  code: string;
}

export type DisconnectRequest = Record<string, never>;
export type StatusRequest = Record<string, never>;

export type ConnectionState =
  | "Disconnected"
  | "Disconnecting"
  | "Connecting"
  | "Connected"
  | "Error";

export interface ConnectionSnapshot {
  state: ConnectionState;
  /** User-facing text sanitized by the backend before transport. */
  diagnostic?: string;
  output?: OutputLine[];
  operationId?: string;
  retrySafe?: boolean;
  recovering?: boolean;
}

export interface SstpMessageContracts {
  [SSTP_HANDLERS.connect]: {
    request: ConnectRequest;
    response: ConnectionSnapshot;
  };
  [SSTP_HANDLERS.disconnect]: {
    request: DisconnectRequest;
    response: ConnectionSnapshot;
  };
  [SSTP_HANDLERS.status]: {
    request: StatusRequest;
    response: ConnectionSnapshot;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isConnectRequest(value: unknown): value is ConnectRequest {
  if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, "code")) {
    return false;
  }

  const { code } = value;
  return typeof code === "string" && code.length > 0 && !code.includes("\0");
}

export function isEmptyRequest(value: unknown): value is DisconnectRequest | StatusRequest {
  return isRecord(value) && Reflect.ownKeys(value).length === 0;
}

export function isConnectionState(value: unknown): value is ConnectionState {
  return (
    value === "Disconnected" ||
    value === "Connecting" ||
    value === "Disconnecting" ||
    value === "Connected" ||
    value === "Error"
  );
}

export function isConnectionSnapshot(value: unknown): value is ConnectionSnapshot {
  if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, "state")) {
    return false;
  }

  return (
    isConnectionState(value.state) &&
    (!("diagnostic" in value) || typeof value.diagnostic === "string")
  );
}
