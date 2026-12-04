import { afterEach, describe, expect, it, vi } from "vitest";
import { SilentUpdateController, updateOnLaunch, updateProgressText, updateScreenHtml, type UpdaterLike } from "./auto-update.js";

class FakeUpdater implements UpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  allowDowngrade = true;
  checks = 0;
  installs: Array<[boolean | undefined, boolean | undefined]> = [];
  failCheck = false;
  failInstall = false;
  protected listeners = new Map<string, Array<(value: never) => void>>();
  on(event: string, listener: (value: never) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  emit(event: string, value: unknown): void { for (const listener of this.listeners.get(event) ?? []) listener(value as never); }
  async checkForUpdates(): Promise<unknown> {
    this.checks += 1;
    if (this.failCheck) throw new Error("offline");
    return null;
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    if (this.failInstall) throw new Error("installer missing");
    this.installs.push([isSilent, isForceRunAfter]);
  }
}

describe("silent update controller", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("downloads in the background and installs only when asked at close time, once, silently, reopening the app", async () => {
    vi.useFakeTimers();
    const updater = new FakeUpdater();
    const controller = new SilentUpdateController(updater, { firstCheckDelayMs: 1_000, checkIntervalMs: 10_000, log: () => undefined });
    controller.start();
    expect(updater.autoDownload).toBe(true);
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(updater.allowPrerelease).toBe(false);
    expect(updater.allowDowngrade).toBe(false);
    expect(updater.checks).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updater.checks).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updater.checks).toBe(2);

    expect(controller.installIfPending()).toBe(false);
    updater.emit("update-downloaded", { version: "0.2.39" });
    expect(updater.installs).toEqual([]);
    expect(controller.pendingUpdateVersion).toBe("0.2.39");
    expect(controller.installIfPending()).toBe(true);
    expect(controller.installIfPending()).toBe(false);
    expect(updater.installs).toEqual([[false, true]]); // visible installer (progress bar), reopens after
    expect(controller.pendingUpdateVersion).toBeNull();
    controller.stop();
  });

  it("keeps working on the installed version when GitHub is unreachable or the installer cannot start", async () => {
    vi.useFakeTimers();
    const updater = new FakeUpdater();
    updater.failCheck = true;
    const logs: string[] = [];
    const controller = new SilentUpdateController(updater, { firstCheckDelayMs: 10, log: (message) => logs.push(message) });
    controller.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(logs.some((line) => line.includes("failed"))).toBe(true);
    updater.emit("error", new Error("network"));
    updater.emit("update-downloaded", { version: "0.2.40" });
    updater.failInstall = true;
    expect(controller.installIfPending()).toBe(false);
    expect(controller.pendingUpdateVersion).toBe("0.2.40");
    controller.stop();
  });

  describe("update on launch", () => {
    class LaunchUpdater extends FakeUpdater {
      result: unknown = null;
      checkDelayMs = 0;
      failDownload = false;
      downloads = 0;
      removed: string[] = [];
      override async checkForUpdates(): Promise<unknown> {
        this.checks += 1;
        if (this.failCheck) throw new Error("offline");
        if (this.checkDelayMs) await new Promise((resolve) => setTimeout(resolve, this.checkDelayMs));
        return this.result;
      }
      async downloadUpdate(): Promise<unknown> {
        this.downloads += 1;
        this.emit("download-progress", { percent: 42.4 });
        if (this.failDownload) throw new Error("connection reset");
        return ["installer.exe"];
      }
      removeListener(event: string): this { this.removed.push(event); return this; }
    }
    const screen = () => {
      const calls: string[] = [];
      return { calls, ui: { show: (v: string) => calls.push(`show ${v}`), progress: (p: { percent: number }) => calls.push(`progress ${p.percent}`), close: () => calls.push("close") } };
    };

    it("shows the update screen, downloads with progress and hands over to the installer when GitHub has a newer version", async () => {
      const updater = new LaunchUpdater();
      updater.result = { isUpdateAvailable: true, updateInfo: { version: "0.2.40" } };
      const { calls, ui } = screen();
      await expect(updateOnLaunch(updater, ui, { log: () => undefined })).resolves.toBe(true);
      expect(updater.autoDownload).toBe(false);
      expect(updater.allowDowngrade).toBe(false);
      expect(calls).toEqual(["show 0.2.40", "progress 42.4"]);
      expect(updater.installs).toEqual([[false, true]]); // visible installer (progress bar), reopens after
      expect(updater.removed).toEqual(expect.arrayContaining(["download-progress", "error"]));
    });

    it("opens the installed version without any screen when up to date, offline or slow", async () => {
      for (const setup of [
        (u: LaunchUpdater) => { u.result = { isUpdateAvailable: false, updateInfo: { version: "0.2.39" } }; },
        (u: LaunchUpdater) => { u.failCheck = true; },
        (u: LaunchUpdater) => { u.result = null; },
      ]) {
        const updater = new LaunchUpdater();
        setup(updater);
        const { calls, ui } = screen();
        await expect(updateOnLaunch(updater, ui, { log: () => undefined })).resolves.toBe(false);
        expect(calls).toEqual([]);
        expect(updater.installs).toEqual([]);
      }
      vi.useFakeTimers();
      const slow = new LaunchUpdater();
      slow.result = { isUpdateAvailable: true, updateInfo: { version: "0.2.40" } };
      slow.checkDelayMs = 60_000;
      const { calls, ui } = screen();
      const pending = updateOnLaunch(slow, ui, { checkTimeoutMs: 5_000, log: () => undefined });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toBe(false);
      expect(calls).toEqual([]);
    });

    it("closes the screen and opens normally when the download fails", async () => {
      const updater = new LaunchUpdater();
      updater.result = { isUpdateAvailable: true, updateInfo: { version: "0.2.40" } };
      updater.failDownload = true;
      const { calls, ui } = screen();
      await expect(updateOnLaunch(updater, ui, { log: () => undefined })).resolves.toBe(false);
      expect(calls).toEqual(["show 0.2.40", "progress 42.4", "close"]);
      expect(updater.installs).toEqual([]);
    });
  });

  it("describes download progress in Arabic with size and speed, clamped to 0-100", () => {
    expect(updateProgressText({ percent: 42.4, transferred: 26_528_563, total: 63_019_008, bytesPerSecond: 1_887_437 }))
      .toEqual({ percent: 42, text: "جارٍ التنزيل 42% — 25.3 من 60.1 ميجابايت — 1.8 ميجابايت/ث" });
    expect(updateProgressText({ percent: 140 }).percent).toBe(100);
    expect(updateProgressText({ percent: Number.NaN })).toEqual({ percent: 0, text: "جارٍ التنزيل 0%" });
  });

  it("the update screen has a progress bar the download fills", () => {
    const html = updateScreenHtml("0.2.40");
    expect(html).toContain('id="nabta-update-bar"');
    expect(html).toContain('role="progressbar"');
  });

  it("renders an Arabic update screen and never injects markup from the version string", () => {
    const html = updateScreenHtml("0.2.39<script>alert(1)</script>");
    expect(html).toContain('dir="rtl"');
    expect(html).toContain("جارٍ تحديث نبتة");
    expect(html).not.toContain("<script>");
  });
});
