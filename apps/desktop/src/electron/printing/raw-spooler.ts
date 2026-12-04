import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";

export interface RawSpoolResult {
  jobId: number;
  bytesWritten: number;
}

export interface RawSpooler {
  submit(printerName: string, documentName: string, payload: Buffer): Promise<RawSpoolResult>;
}

const RAW_SPOOLER_CSHARP = `using System; using System.Runtime.InteropServices;
public static class NabtaRawLabelSpooler {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public class DOC_INFO_1 { public string pDocName; public string pOutputFile; public string pDataType; }
  [DllImport("winspool.drv", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool OpenPrinter(string pPrinterName, out IntPtr hPrinter, IntPtr pDefault);
  [DllImport("winspool.drv", SetLastError=true)] static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError=true, CharSet=CharSet.Unicode)] static extern int StartDocPrinter(IntPtr hPrinter, int level, [In] DOC_INFO_1 di);
  [DllImport("winspool.drv", SetLastError=true)] static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError=true)] static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError=true)] static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError=true)] static extern bool WritePrinter(IntPtr hPrinter, byte[] data, int count, out int written);
  static void Check(bool ok) { if(!ok) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
  public static string Send(string printer, string document, byte[] payload) {
    IntPtr handle; Check(OpenPrinter(printer, out handle, IntPtr.Zero));
    try {
      var info=new DOC_INFO_1 { pDocName=document, pOutputFile=null, pDataType="RAW" };
      int job=StartDocPrinter(handle,1,info); if(job<=0) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      try { Check(StartPagePrinter(handle)); try { int written; Check(WritePrinter(handle,payload,payload.Length,out written)); if(written!=payload.Length) throw new InvalidOperationException("Windows spooler accepted only part of the TSPL command."); return job+":"+written; } finally { EndPagePrinter(handle); } } finally { EndDocPrinter(handle); }
    } finally { ClosePrinter(handle); }
  }
}`;

function runPowerShell(script: string, environment: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
      windowsHide: true,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Windows RAW spooler timed out"));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || `Windows RAW spooler exited with ${code ?? "an unknown"} error`));
    });
  });
}

/** Sends TSPL bytes unchanged through the Windows RAW print processor. */
export class WindowsRawSpooler implements RawSpooler {
  async submit(printerName: string, documentName: string, payload: Buffer): Promise<RawSpoolResult> {
    if (process.platform !== "win32") throw new Error("RAW label printing is supported on Windows only");
    if (!printerName.trim() || !documentName.trim() || payload.length === 0) throw new Error("Invalid RAW print request");
    const source = Buffer.from(RAW_SPOOLER_CSHARP, "utf8").toString("base64");
    const payloadPath = join(os.tmpdir(), `nabta-tspl-${randomUUID()}.bin`);
    await writeFile(payloadPath, payload, { mode: 0o600 });
    let output: string;
    try {
      const script = "$source=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:NABTA_RAW_SOURCE)); Add-Type -TypeDefinition $source -ErrorAction Stop; $data=[IO.File]::ReadAllBytes($env:NABTA_RAW_FILE); [NabtaRawLabelSpooler]::Send($env:NABTA_RAW_PRINTER,$env:NABTA_RAW_DOCUMENT,$data)";
      output = await runPowerShell(script, {
        ...process.env,
        NABTA_RAW_SOURCE: source,
        NABTA_RAW_FILE: payloadPath,
        NABTA_RAW_PRINTER: printerName,
        NABTA_RAW_DOCUMENT: documentName,
      });
    } finally {
      await rm(payloadPath, { force: true }).catch(() => undefined);
    }
    const match = /^(\d+):(\d+)$/u.exec(output);
    if (!match) throw new Error("Windows RAW spooler returned an invalid result");
    return { jobId: Number(match[1]), bytesWritten: Number(match[2]) };
  }
}

/**
 * Keeps one PowerShell helper alive with the RAW spooler type compiled once.
 *
 * Starting PowerShell and compiling the C# type took 0.8-3.9 s per command on
 * a cashier PC, which is the delay a cashier felt when the drawer opened or a
 * TSPL label printed. The helper receives one job per stdin line and answers
 * on stdout, so warm jobs cost only the Windows spooler call itself.
 *
 * Safety: if the helper cannot start, the job is sent through the one-shot
 * spooler instead. If the helper dies or times out after a job was handed to
 * it, the job is NOT resent (the printer may already have received it), so a
 * drawer pulse or label is never duplicated by a retry.
 */
const PERSISTENT_HELPER_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
  "$source=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:NABTA_RAW_SOURCE))",
  "Add-Type -TypeDefinition $source -ErrorAction Stop",
  "[Console]::Out.WriteLine('READY'); [Console]::Out.Flush()",
  "while ($true) {",
  "  $line=[Console]::In.ReadLine(); if ($line -eq $null) { break }",
  "  $parts=$line.Split([char]9); $id=$parts[0]",
  "  try {",
  "    $printer=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[1]))",
  "    $document=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[2]))",
  "    $data=[Convert]::FromBase64String($parts[3])",
  "    $result=[NabtaRawLabelSpooler]::Send($printer,$document,$data)",
  "    [Console]::Out.WriteLine($id + [char]9 + 'OK' + [char]9 + $result)",
  "  } catch {",
  "    $message=($_.Exception.Message -replace '[\\r\\n\\t]',' ')",
  "    [Console]::Out.WriteLine($id + [char]9 + 'ERR' + [char]9 + $message)",
  "  }",
  "  [Console]::Out.Flush()",
  "}",
].join("\n");

interface PendingRawJob {
  resolve(result: RawSpoolResult): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

type HelperProcess = ReturnType<typeof spawn>;

export class PersistentWindowsRawSpooler implements RawSpooler {
  private child: HelperProcess | null = null;
  private ready: Promise<HelperProcess> | null = null;
  private readonly pending = new Map<string, PendingRawJob>();
  private stdoutBuffer = "";
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly fallback: RawSpooler = new WindowsRawSpooler(),
    private readonly options: { startTimeoutMs?: number; jobTimeoutMs?: number; command?: string } = {},
  ) {}

  /** Starts the helper in the background so the first real job is fast too. */
  warmUp(): void {
    if (process.platform !== "win32") return;
    void this.start().catch(() => undefined);
  }

  submit(printerName: string, documentName: string, payload: Buffer): Promise<RawSpoolResult> {
    if (process.platform !== "win32") return Promise.reject(new Error("RAW label printing is supported on Windows only"));
    if (!printerName.trim() || !documentName.trim() || payload.length === 0) return Promise.reject(new Error("Invalid RAW print request"));
    // One job at a time per helper keeps Windows spooler calls ordered.
    const job = this.chain.catch(() => undefined).then(() => this.run(printerName, documentName, payload));
    this.chain = job;
    return job;
  }

  dispose(): void {
    const child = this.child;
    this.child = null;
    this.ready = null;
    child?.stdin?.end();
    child?.kill();
  }

  private async run(printerName: string, documentName: string, payload: Buffer): Promise<RawSpoolResult> {
    let child: HelperProcess;
    try {
      child = await this.start();
    } catch {
      // Nothing was handed to the printer yet, so the one-shot path is safe.
      return this.fallback.submit(printerName, documentName, payload);
    }
    const id = randomUUID();
    const encode = (value: string) => Buffer.from(value, "utf8").toString("base64");
    return new Promise<RawSpoolResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Windows RAW spooler timed out"));
        // A stuck spooler call would block every later job; start fresh.
        this.dispose();
      }, this.options.jobTimeoutMs ?? 15_000);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin!.write(`${id}\t${encode(printerName)}\t${encode(documentName)}\t${payload.toString("base64")}\n`);
    });
  }

  private start(): Promise<HelperProcess> {
    if (this.ready) return this.ready;
    const attempt = new Promise<HelperProcess>((resolve, reject) => {
      const encoded = Buffer.from(PERSISTENT_HELPER_SCRIPT, "utf16le").toString("base64");
      const child = spawn(this.options.command ?? "powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        windowsHide: true,
        env: { ...process.env, NABTA_RAW_SOURCE: Buffer.from(RAW_SPOOLER_CSHARP, "utf8").toString("base64") },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let started = false;
      let stderr = "";
      const startTimer = setTimeout(() => {
        if (started) return;
        child.kill();
        reject(new Error("Windows RAW spooler helper did not start"));
      }, this.options.startTimeoutMs ?? 30_000);
      child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-2_000); });
      child.stdout!.on("data", (chunk: Buffer) => {
        this.stdoutBuffer += chunk.toString("utf8");
        let newline = this.stdoutBuffer.indexOf("\n");
        while (newline >= 0) {
          const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/u, "");
          this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
          if (!started && line === "READY") {
            started = true;
            clearTimeout(startTimer);
            resolve(child);
          } else {
            this.handleLine(line);
          }
          newline = this.stdoutBuffer.indexOf("\n");
        }
      });
      const fail = (error: Error) => {
        clearTimeout(startTimer);
        if (this.child === child) { this.child = null; this.ready = null; }
        this.stdoutBuffer = "";
        for (const [id, job] of this.pending) {
          clearTimeout(job.timer);
          job.reject(error);
          this.pending.delete(id);
        }
        if (!started) reject(error);
      };
      child.once("error", (error) => fail(error));
      child.once("exit", (code) => fail(new Error(stderr.trim() || `Windows RAW spooler helper exited with ${code ?? "an unknown"} code`)));
      this.child = child;
    });
    this.ready = attempt;
    attempt.catch(() => { if (this.ready === attempt) this.ready = null; });
    return attempt;
  }

  private handleLine(line: string): void {
    const [id, status, detail = ""] = line.split("\t");
    const job = id ? this.pending.get(id) : undefined;
    if (!job) return;
    this.pending.delete(id!);
    clearTimeout(job.timer);
    if (status === "OK") {
      const match = /^(\d+):(\d+)$/u.exec(detail.trim());
      if (match) job.resolve({ jobId: Number(match[1]), bytesWritten: Number(match[2]) });
      else job.reject(new Error("Windows RAW spooler returned an invalid result"));
    } else {
      job.reject(new Error(detail || "Windows RAW spooler failed"));
    }
  }
}
