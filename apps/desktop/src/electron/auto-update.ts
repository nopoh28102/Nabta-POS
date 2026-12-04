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
      // Visible installer: the cashier sees its progress bar; the finish page
      // is skipped during updates and the program reopens by itself.
      this.updater.quitAndInstall(false, true);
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

/** The extra updater surface the launch check needs. */
export interface LaunchUpdaterLike extends UpdaterLike {
  checkForUpdates(): Promise<{ isUpdateAvailable?: boolean; updateInfo?: { version?: string } } | null | unknown>;
  downloadUpdate(): Promise<unknown>;
  on(event: "download-progress", listener: (info: UpdateProgress) => void): unknown;
  on(event: "update-downloaded", listener: (info: { version: string }) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener?(event: string, listener: (...args: never[]) => void): unknown;
}

export interface UpdateProgress {
  percent: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
}

export interface LaunchUpdateScreen {
  show(version: string): void;
  progress(info: UpdateProgress): void;
  close(): void;
}

export interface LaunchUpdateOptions {
  /** How long the start of the program may wait to learn whether an update exists. */
  checkTimeoutMs?: number;
  /** Upper bound for downloading the installer before giving up and opening normally. */
  downloadTimeoutMs?: number;
  log?: (message: string, detail?: unknown) => void;
}

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    work.then((value) => { clearTimeout(timer); resolvePromise(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
}

/**
 * Runs once when the program opens, before the cash register and its local
 * database start. With internet and a newer release on GitHub, it shows the
 * update screen, downloads (instantly when an earlier session already did),
 * and hands over to the installer, which reopens the program. Returns true
 * only when the installer took over; offline, slow or failing checks return
 * false quickly and the program opens on the installed version as usual.
 */
export async function updateOnLaunch(updater: LaunchUpdaterLike, screen: LaunchUpdateScreen, options: LaunchUpdateOptions = {}): Promise<boolean> {
  const log = options.log ?? ((text: string, extra?: unknown) => console.error(`[nabta-update] ${text}`, extra ?? ""));
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  // The updater also reports failures as events; without a listener an
  // EventEmitter "error" would throw instead of letting the program open.
  const onError = (error: Error) => log("launch update check failed", error);
  updater.on("error", onError);
  let result: { isUpdateAvailable?: boolean; updateInfo?: { version?: string } } | null;
  try {
    result = await withTimeout(updater.checkForUpdates(), options.checkTimeoutMs ?? 5_000, "update check") as typeof result;
  } catch (error) {
    log("no update check at launch; opening the installed version", error);
    updater.removeListener?.("error", onError as never);
    return false;
  }
  const version = result?.updateInfo?.version;
  if (!result?.isUpdateAvailable || !version) {
    updater.removeListener?.("error", onError as never);
    return false;
  }
  screen.show(version);
  const onProgress = (info: UpdateProgress) => screen.progress(info);
  updater.on("download-progress", onProgress);
  try {
    await withTimeout(updater.downloadUpdate(), options.downloadTimeoutMs ?? 15 * 60_000, "update download");
    log(`update ${version} ready at launch; installing now`);
    updater.quitAndInstall(false, true);
    return true;
  } catch (error) {
    log("launch update could not be completed; opening the installed version", error);
    screen.close();
    return false;
  } finally {
    updater.removeListener?.("download-progress", onProgress as never);
    updater.removeListener?.("error", onError as never);
  }
}

/** Arabic progress line, e.g. "جارٍ التنزيل 42% — 25.3 من 60.1 ميجابايت — 1.8 ميجابايت/ث". */
export function updateProgressText(info: UpdateProgress): { percent: number; text: string } {
  const percent = Math.max(0, Math.min(100, Math.round(Number(info.percent) || 0)));
  const mb = (bytes: number) => (bytes / 1_048_576).toFixed(1);
  const parts = [`جارٍ التنزيل ${percent}%`];
  if (Number.isFinite(info.total) && (info.total ?? 0) > 0 && Number.isFinite(info.transferred)) parts.push(`${mb(info.transferred!)} من ${mb(info.total!)} ميجابايت`);
  if (Number.isFinite(info.bytesPerSecond) && (info.bytesPerSecond ?? 0) > 0) parts.push(`${mb(info.bytesPerSecond!)} ميجابايت/ث`);
  return { percent, text: parts.join(" — ") };
}

/** Shown only while an update is being installed. */
export function updateScreenHtml(version: string): string {
  const safeVersion = version.replace(/[^0-9A-Za-z.\-+]/gu, "");
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>تحديث نبتة</title>
<style>
  html,body{margin:0;height:100%;font-family:"Segoe UI",Tahoma,sans-serif;background:#f0fdf4;color:#14532d}
  main{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;text-align:center;padding:24px;box-sizing:border-box}
  .bar{width:100%;max-width:400px;height:14px;border-radius:999px;background:#dcfce7;overflow:hidden;border:1px solid #bbf7d0}
  .bar>div{height:100%;width:0;background:linear-gradient(90deg,#16a34a,#22c55e);transition:width .3s ease}
  .spinner{width:46px;height:46px;border:5px solid #bbf7d0;border-top-color:#16a34a;border-radius:50%;animation:spin 1s linear infinite}
  h1{margin:0;font-size:22px} p{margin:0;font-size:15px;color:#166534}
  @keyframes spin{to{transform:rotate(360deg)}}
</style></head><body><main>
  <div class="spinner" aria-hidden="true"></div>
  <h1>جارٍ تحديث نبتة إلى الإصدار ${safeVersion}</h1>
  <div class="bar" role="progressbar" aria-label="تقدم التحديث" aria-valuemin="0" aria-valuemax="100"><div id="nabta-update-bar"></div></div>
  <p id="nabta-update-progress" aria-live="polite">جارٍ تجهيز التحديث…</p>
  <p>بياناتك محفوظة. لا تُطفئ الجهاز؛ سيفتح البرنامج تلقائيًا بعد انتهاء التحديث.</p>
</main></body></html>`;
}
