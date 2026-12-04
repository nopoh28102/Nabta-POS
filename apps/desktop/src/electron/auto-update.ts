/**
 * Silent updates from GitHub Releases (no Nabta server involved).
 *
 * - Checks shortly after start and every few hours; downloads in the
 *   background without any message to the cashier.
 * - Never restarts during work: a downloaded update is installed only when
 *   the program is being closed, after the local database has stopped
 *   cleanly. The installer then reopens the program automatically.
 * - Any updater failure (offline, GitHub unreachable, bad file) is logged
 *   and ignored; the cashier keeps working on the installed version.
 */
export interface UpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  on(event: "update-downloaded", listener: (info: { version: string }) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface SilentUpdateOptions {
  firstCheckDelayMs?: number;
  checkIntervalMs?: number;
  log?: (message: string, detail?: unknown) => void;
}

export class SilentUpdateController {
  private pendingVersion: string | null = null;
  private installing = false;
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly updater: UpdaterLike, private readonly options: SilentUpdateOptions = {}) {}

  start(): void {
    this.updater.autoDownload = true;
    // Installation is triggered explicitly at close time (see installIfPending),
    // so the database is stopped before the installer replaces any files.
    this.updater.autoInstallOnAppQuit = false;
    this.updater.allowPrerelease = false;
    this.updater.allowDowngrade = false;
    this.updater.on("update-downloaded", (info) => {
      this.pendingVersion = info.version;
      this.log(`update ${info.version} downloaded; it will be installed when the program closes`);
    });
    this.updater.on("error", (error) => this.log("update check failed; continuing on the installed version", error));
    const check = () => { void this.updater.checkForUpdates().catch((error: unknown) => this.log("update check failed", error)); };
    this.timers.push(setTimeout(check, this.options.firstCheckDelayMs ?? 60_000));
    const interval = setInterval(check, this.options.checkIntervalMs ?? 4 * 60 * 60_000);
    interval.unref?.();
    this.timers.push(interval);
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  get pendingUpdateVersion(): string | null {
    return this.installing ? null : this.pendingVersion;
  }

  /**
   * Hands over to the installer (silent, reopens the program afterwards).
   * Returns false when there is nothing to install or the handover failed,
   * in which case the caller should simply quit as usual.
   */
  installIfPending(): boolean {
    if (!this.pendingVersion || this.installing) return false;
    this.installing = true;
    try {
      this.updater.quitAndInstall(true, true);
      return true;
    } catch (error) {
      this.installing = false;
      this.log("could not start the update installer; closing normally", error);
      return false;
    }
  }

  private log(message: string, detail?: unknown): void {
    (this.options.log ?? ((text: string, extra?: unknown) => console.error(`[nabta-update] ${text}`, extra ?? "")))(message, detail);
  }
}

/** Shown only while an update is being installed. */
export function updateScreenHtml(version: string): string {
  const safeVersion = version.replace(/[^0-9A-Za-z.\-+]/gu, "");
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>تحديث نبتة</title>
<style>
  html,body{margin:0;height:100%;font-family:"Segoe UI",Tahoma,sans-serif;background:#f0fdf4;color:#14532d}
  main{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;text-align:center;padding:24px;box-sizing:border-box}
  .spinner{width:46px;height:46px;border:5px solid #bbf7d0;border-top-color:#16a34a;border-radius:50%;animation:spin 1s linear infinite}
  h1{margin:0;font-size:22px} p{margin:0;font-size:15px;color:#166534}
  @keyframes spin{to{transform:rotate(360deg)}}
</style></head><body><main>
  <div class="spinner" role="progressbar" aria-label="جارٍ التحديث"></div>
  <h1>جارٍ تحديث نبتة إلى الإصدار ${safeVersion}</h1>
  <p>بياناتك محفوظة. لا تُطفئ الجهاز؛ سيفتح البرنامج تلقائيًا بعد انتهاء التحديث.</p>
</main></body></html>`;
}
