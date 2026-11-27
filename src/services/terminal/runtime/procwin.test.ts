import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWinProcessTable, parseWinProcessTable } from './procwin'
import { activityForPid } from './procScan'

describe('parseWinProcessTable', () => {
  it('reads pid, parent and name, without .exe', () => {
    const tree = parseWinProcessTable('0 0 [System Process]\n4 0 System\n100 4 cmd.exe\n200 100 node.exe\n300 200 Codex.EXE\n')
    expect(tree.nameByPid.get(100)).toBe('cmd')
    expect(tree.nameByPid.get(300)).toBe('Codex')
    expect(tree.nameByPid.has(0)).toBe(false)
    expect(tree.childrenByPid.get(100)).toEqual([200])
    expect(tree.childrenByPid.get(200)).toEqual([300])
  })

  it('keeps names with spaces', () => {
    expect(parseWinProcessTable('7 1 Cate Vitor.exe\r\n').nameByPid.get(7)).toBe('Cate Vitor')
  })

  it('takes a Windows shell for a shell, not for a running program', () => {
    const tree = parseWinProcessTable('10 1 cmd.exe\n11 10 node.exe\n20 1 powershell.exe\n')
    expect(activityForPid(10, tree)).toEqual({ type: 'running', processName: 'node' })
    expect(activityForPid(20, tree)).toEqual({ type: 'idle' })
  })
})

/** A reader double: answers each request line with `answer()`. */
function fakeReader(answer: () => string | null) {
  const started: Array<ChildProcess & { stdin: PassThrough; stdout: PassThrough }> = []
  const start = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      exitCode: null as number | null,
      kill: vi.fn(function (this: { exitCode: number | null; emit(e: string): void }) { this.exitCode = 1; this.emit('exit') }),
      unref: vi.fn(),
    })
    // A real reader answers later, never within the write.
    child.stdin.on('data', () => queueMicrotask(() => {
      const out = answer()
      if (out !== null) child.stdout.write(`${out}\n.\n`)
    }))
    started.push(child as never)
    return child as unknown as ChildProcess
  }
  return { start, started }
}

describe('createWinProcessTable', () => {
  afterEach(() => { vi.useRealTimers() })

  it('answers from one reader, sharing an answer between concurrent calls', async () => {
    let n = 0
    const reader = fakeReader(() => `${++n} 0 a${n}.exe`)
    const table = createWinProcessTable({ start: reader.start })
    const [a, b] = await Promise.all([table.snapshot(), table.snapshot()])
    expect(a).toBe(b)
    expect(a.nameByPid.get(1)).toBe('a1')
    expect((await table.snapshot()).nameByPid.get(2)).toBe('a2')
    expect(reader.started).toHaveLength(1)
    table.dispose()
  })

  it('reads as empty while its reader is gone, and starts a new one next time', async () => {
    const reader = fakeReader(() => '5 0 x.exe')
    const table = createWinProcessTable({ start: reader.start })
    await table.snapshot()
    reader.started[0].emit('exit')
    expect((await table.snapshot()).nameByPid.get(5)).toBe('x')
    expect(reader.started).toHaveLength(2)
    table.dispose()
  })

  it('replaces a reader that stops answering', async () => {
    vi.useFakeTimers()
    let silent = false
    const reader = fakeReader(() => (silent ? null : '9 0 y.exe'))
    const table = createWinProcessTable({ start: reader.start })
    await table.snapshot()
    silent = true
    const stuck = table.snapshot()
    await vi.advanceTimersByTimeAsync(3_000)
    expect((await stuck).nameByPid.size).toBe(0)
    expect(reader.started[0].kill).toHaveBeenCalled()
    silent = false
    expect((await table.snapshot()).nameByPid.get(9)).toBe('y')
    expect(reader.started).toHaveLength(2)
    table.dispose()
  })
})

describe.runIf(process.platform === 'win32')('the Windows reader', () => {
  it('finds this test process and its parent', async () => {
    const table = createWinProcessTable()
    try {
      const tree = await table.snapshot()
      expect(tree.nameByPid.get(process.pid)?.toLowerCase()).toBe('node')
      expect(tree.childrenByPid.get(process.ppid)).toContain(process.pid)
      // Later answers come from the same reader, without a new PowerShell.
      const t = performance.now()
      expect((await table.snapshot()).nameByPid.size).toBeGreaterThan(10)
      expect(performance.now() - t).toBeLessThan(1_000)
    } finally {
      table.dispose()
    }
  }, 30_000)
})
