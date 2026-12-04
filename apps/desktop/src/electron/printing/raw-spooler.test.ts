import { afterEach, describe, expect, it } from "vitest";
import { PersistentWindowsRawSpooler, type RawSpooler } from "./raw-spooler.js";

// Uses a printer name that cannot exist, so no paper is printed and no real
// cash drawer is pulsed while testing the helper protocol and latency.
const missingPrinter = "نبتة طابعة غير موجودة للاختبار";
const drawerPulse = Buffer.from([0x1B, 0x70, 0, 25, 250]);

describe.runIf(process.platform === "win32")("persistent Windows RAW spooler", () => {
  const spoolers: PersistentWindowsRawSpooler[] = [];
  afterEach(() => { for (const spooler of spoolers.splice(0)) spooler.dispose(); });

  it("keeps one warm helper: later jobs skip PowerShell start-up and survive spooler errors", async () => {
    let fallbackCalls = 0;
    const fallback: RawSpooler = { submit: async () => { fallbackCalls += 1; throw new Error("fallback must not run"); } };
    const spooler = new PersistentWindowsRawSpooler(fallback);
    spoolers.push(spooler);
    spooler.warmUp();
    await expect(spooler.submit(missingPrinter, "Nabta cash drawer", drawerPulse)).rejects.toThrow();
    const durations: number[] = [];
    for (let index = 0; index < 5; index += 1) {
      const startedAt = performance.now();
      await expect(spooler.submit(`${missingPrinter} ${index}`, "Nabta cash drawer", drawerPulse)).rejects.toThrow(/printer|طابعة|Send/i);
      durations.push(performance.now() - startedAt);
    }
    // A cold PowerShell + Add-Type start measured 0.8-3.9 s; warm jobs must not pay it.
    expect(Math.max(...durations)).toBeLessThan(300);
    expect(fallbackCalls).toBe(0);
  }, 60_000);

  it("uses the one-shot spooler only when the helper cannot start", async () => {
    let fallbackCalls = 0;
    const fallback: RawSpooler = { submit: async (_printer, _document, payload) => { fallbackCalls += 1; return { jobId: 7, bytesWritten: payload.length }; } };
    const spooler = new PersistentWindowsRawSpooler(fallback, { command: "nabta-helper-that-does-not-exist.exe" });
    spoolers.push(spooler);
    await expect(spooler.submit("any", "Nabta cash drawer", drawerPulse)).resolves.toEqual({ jobId: 7, bytesWritten: 5 });
    expect(fallbackCalls).toBe(1);
  });

  it("rejects invalid jobs without starting anything", async () => {
    const spooler = new PersistentWindowsRawSpooler({ submit: async () => { throw new Error("unexpected"); } });
    spoolers.push(spooler);
    await expect(spooler.submit(" ", "doc", drawerPulse)).rejects.toThrow("Invalid RAW print request");
    await expect(spooler.submit("printer", "doc", Buffer.alloc(0))).rejects.toThrow("Invalid RAW print request");
  });
});
