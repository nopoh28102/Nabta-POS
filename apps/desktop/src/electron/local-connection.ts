// Keep the existing terminal ID and never treat an old remote connection as
// permission to open a new (empty or stale) local store.
export const LOCAL_SERVER_PORT = 17443;
export const LOCAL_SERVER_URL = `http://127.0.0.1:${LOCAL_SERVER_PORT}`;
export const LEGACY_LOCAL_TERMINAL_ID = "00000000-0000-4000-8000-000000000003";
export interface DesktopConfig {
  serverUrl: string;
  terminalId?: string;
  certificateFingerprint: string;
  deviceMode?: "PRIMARY" | "SECONDARY";
  terminalRelayKey?: string;
  localInitializationPending?: boolean;
}
const validId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
export function resolveLocalConnection(saved: unknown, hasConfig: boolean, hasLocalData: boolean, newId: string) {
  const previous = saved && typeof saved === "object" ? saved as Partial<DesktopConfig> : {};
  const secondary = previous.deviceMode === "SECONDARY";
  const remote = previous.deviceMode !== "PRIMARY" && typeof previous.serverUrl === "string" && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(previous.serverUrl);
  const newInstall = !hasConfig && !hasLocalData;
  const pending = previous.localInitializationPending === true && !secondary && !remote;
  const recoveryRequired = secondary || remote || (hasConfig && !hasLocalData && !pending);
  const config: DesktopConfig = {
    serverUrl: LOCAL_SERVER_URL,
    terminalId: validId(previous.terminalId) ? previous.terminalId : hasLocalData ? LEGACY_LOCAL_TERMINAL_ID : newId,
    certificateFingerprint: "",
    deviceMode: "PRIMARY",
    ...(newInstall || pending ? { localInitializationPending: true } : {}),
  };
  return { config, recoveryRequired, requireExistingData: !newInstall && !pending };
}
