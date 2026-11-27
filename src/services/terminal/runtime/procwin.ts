// The Windows process table, for terminal activity and agent presence. Node
// has no API for it and `Get-CimInstance` costs a second per call, so one
// hidden PowerShell stays up and answers each request with a Toolhelp32
// snapshot (a few ms): a line from us, the table back, ended by a lone `.`.
// It is started on first use, restarted after it dies or stops answering,
// and never keeps the daemon alive.

import { spawn, type ChildProcess } from 'node:child_process'
import type { ProcTree } from './procfs'

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CateProcessTable {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Entry {
    public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;
    public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;
    public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")] static extern bool First(IntPtr snap, ref Entry e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")] static extern bool Next(IntPtr snap, ref Entry e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static string Table() {
    IntPtr snap = CreateToolhelp32Snapshot(2, 0);
    if (snap == new IntPtr(-1)) return "";
    var sb = new StringBuilder();
    try {
      var e = new Entry(); e.dwSize = (uint)Marshal.SizeOf(typeof(Entry));
      for (bool ok = First(snap, ref e); ok; ok = Next(snap, ref e))
        sb.Append(e.th32ProcessID).Append(' ').Append(e.th32ParentProcessID).Append(' ').Append(e.szExeFile).Append('\n');
    } finally { CloseHandle(snap); }
    return sb.ToString();
  }
}
'@
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  [Console]::Out.Write([CateProcessTable]::Table() + ".` + '`n' + String.raw`")
  [Console]::Out.Flush()
}
`

const END = '\n.\n'
/** The first answer waits for PowerShell to start and compile the reader. */
const FIRST_TIMEOUT_MS = 15_000
const TIMEOUT_MS = 3_000

const empty = (): ProcTree => ({ nameByPid: new Map(), childrenByPid: new Map() })

/** Parses `<pid> <ppid> <exe name>` lines. Names lose their `.exe`, so they
 *  read as on POSIX (`codex`, `cmd`) for the agents' process matchers. */
export function parseWinProcessTable(stdout: string): ProcTree {
  const tree = empty()
  for (const line of stdout.split('\n')) {
    const m = line.match(/^(\d+) (\d+) (.*\S)\s*$/)
    if (!m) continue
    const pid = parseInt(m[1], 10)
    const ppid = parseInt(m[2], 10)
    // The idle process (pid 0) lists itself as its own parent.
    if (pid === 0) continue
    tree.nameByPid.set(pid, m[3].replace(/\.exe$/i, ''))
    const siblings = tree.childrenByPid.get(ppid)
    if (siblings) siblings.push(pid)
    else tree.childrenByPid.set(ppid, [pid])
  }
  return tree
}

export interface WinProcessTable {
  /** The process table now. Concurrent calls share one answer; a failure
   *  reads as an empty table. */
  snapshot(): Promise<ProcTree>
  dispose(): void
}

export interface WinProcessTableDeps {
  /** Starts the reader (tests inject). */
  start?: () => ChildProcess
}

function startReader(): ChildProcess {
  const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64')
  return spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    stdio: ['pipe', 'pipe', 'ignore'],
    // The daemon has no console: without it the reader would show a window.
    windowsHide: true,
  })
}

export function createWinProcessTable(deps: WinProcessTableDeps = {}): WinProcessTable {
  const start = deps.start ?? startReader
  let child: ChildProcess | null = null
  let answered = false
  let buffer = ''
  let inFlight: Promise<ProcTree> | null = null
  let settle: ((tree: ProcTree) => void) | null = null
  let disposed = false

  const finish = (tree: ProcTree): void => {
    const resolve = settle
    settle = null
    inFlight = null
    resolve?.(tree)
  }

  const stop = (): void => {
    const current = child
    child = null
    buffer = ''
    answered = false
    if (current && current.exitCode === null) current.kill()
  }

  const ensure = (): ChildProcess | null => {
    if (child) return child
    let started: ChildProcess
    try {
      started = start()
    } catch {
      return null
    }
    child = started
    started.on('error', () => { if (child === started) { stop(); finish(empty()) } })
    started.on('exit', () => { if (child === started) { child = null; buffer = ''; answered = false; finish(empty()) } })
    started.stdout?.setEncoding('utf8')
    started.stdout?.on('data', (data: string) => {
      if (child !== started) return
      buffer += data
      const end = buffer.indexOf(END)
      if (end < 0) return
      const table = buffer.slice(0, end)
      buffer = buffer.slice(end + END.length)
      answered = true
      finish(parseWinProcessTable(table))
    })
    // A reader that only waits for our next line must not hold the daemon open.
    started.unref()
    ;(started.stdin as unknown as { unref?: () => void } | null)?.unref?.()
    ;(started.stdout as unknown as { unref?: () => void } | null)?.unref?.()
    return started
  }

  return {
    snapshot() {
      if (disposed) return Promise.resolve(empty())
      if (inFlight) return inFlight
      const reader = ensure()
      if (!reader?.stdin) return Promise.resolve(empty())
      inFlight = new Promise<ProcTree>((resolve) => {
        const timer = setTimeout(() => {
          // A reader that stopped answering is replaced on the next call.
          if (settle === done) { stop(); finish(empty()) }
        }, answered ? TIMEOUT_MS : FIRST_TIMEOUT_MS)
        timer.unref?.()
        const done = (tree: ProcTree): void => { clearTimeout(timer); resolve(tree) }
        settle = done
      })
      const pending = inFlight
      reader.stdin.write('\n', (err) => { if (err && settle) { stop(); finish(empty()) } })
      return pending
    },
    dispose() {
      disposed = true
      stop()
      finish(empty())
    },
  }
}
