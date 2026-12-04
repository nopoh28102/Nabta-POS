import { afterEach, describe, expect, it, vi } from "vitest";
import { SilentUpdateController, updateScreenHtml, type UpdaterLike } from "./auto-update.js";

class FakeUpdater implements UpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  allowDowngrade = true;
  checks = 0;
  installs: Array<[boolean | undefined, boolean | undefined]> = [];
  failCheck = false;
  failInstall = false;
  private listeners = new Map<string, Array<(value: never) => void>>();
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
    expect(updater.installs).toEqual([[true, true]]);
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

  it("renders an Arabic update screen and never injects markup from the version string", () => {
    const html = updateScreenHtml("0.2.39<script>alert(1)</script>");
    expect(html).toContain('dir="rtl"');
    expect(html).toContain("جارٍ تحديث نبتة");
    expect(html).not.toContain("<script>");
  });
});
