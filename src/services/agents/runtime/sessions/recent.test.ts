import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { antigravitySessionStore } from './antigravity'
import { claudeSessionStore } from './claude'
import { codexSessionStore } from './codex'
import { openCodeSessionStore } from './opencode'
import { sameFolder } from './storeFiles'

let homeDir = ''
let cwd = ''
const other = () => path.join(cwd, 'elsewhere')

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'cate-recent-'))
  cwd = path.join(homeDir, 'work', 'medical')
})
afterEach(async () => { await rm(homeDir, { recursive: true, force: true }) })

async function sqlite(file: string, schema: string, rows: Array<{ sql: string; values: Array<string | number | null> }>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const { DatabaseSync } = await import('node:sqlite')
  const database = new DatabaseSync(file)
  try {
    database.exec(schema)
    for (const row of rows) database.prepare(row.sql).run(...row.values)
  } finally {
    database.close()
  }
}

describe('sameFolder', () => {
  it('ignores case, separators, a trailing slash and the extended-length prefix on Windows', () => {
    expect(sameFolder('\\\\?\\C:\\Work\\Medical\\', 'c:/work/medical', 'win32')).toBe(true)
    expect(sameFolder('C:\\Work\\Medical', 'C:\\Work\\Medical2', 'win32')).toBe(false)
  })

  it('is case-sensitive on Linux', () => {
    expect(sameFolder('/work/medical/', '/work/medical', 'linux')).toBe(true)
    expect(sameFolder('/work/Medical', '/work/medical', 'linux')).toBe(false)
  })
})

describe('Claude recent sessions', () => {
  it("lists the cwd's project transcripts with a prompt, newest first, by title or first prompt", async () => {
    const dir = path.join(homeDir, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    await mkdir(dir, { recursive: true })
    const write = async (id: string, lines: object[], mtime: number) => {
      const file = path.join(dir, `${id}.jsonl`)
      await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
      await utimes(file, mtime, mtime)
    }
    await write('old', [{ type: 'user', message: { content: 'first thing' } }], 1_000)
    await write('named', [{ type: 'user', message: { content: 'fix login' } }, { type: 'ai-title', sessionId: 'named', aiTitle: 'Login fix' }], 3_000)
    await write('empty', [{ type: 'user', isMeta: true, message: { content: 'meta only' } }], 4_000)

    const sessions = await claudeSessionStore.recent!({ cwd, homeDir, limit: 10 })
    expect(sessions).toEqual([
      { sessionId: 'named', title: 'Login fix', updatedAt: new Date(3_000_000).toISOString() },
      { sessionId: 'old', title: 'first thing', updatedAt: new Date(1_000_000).toISOString() },
    ])
    expect(await claudeSessionStore.recent!({ cwd, homeDir, limit: 1 })).toHaveLength(1)
    expect(await claudeSessionStore.recent!({ cwd: other(), homeDir, limit: 10 })).toEqual([])
  })
})

describe('Codex recent sessions', () => {
  it('lists unarchived, non-subagent threads of exactly the cwd from the thread index', async () => {
    const insert = 'INSERT INTO threads (id, cwd, title, first_user_message, source, archived, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    await sqlite(path.join(homeDir, '.codex', 'state_5.sqlite'),
      'CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, first_user_message TEXT, source TEXT, archived INTEGER, updated_at INTEGER)', [
        { sql: insert, values: ['t-new', `\\\\?\\${cwd}`, '', 'hello codex', 'cli', 0, 300] },
        { sql: insert, values: ['t-old', cwd, 'Old work', 'x', 'vscode', 0, 100] },
        { sql: insert, values: ['t-archived', cwd, 'Gone', 'x', 'cli', 1, 400] },
        { sql: insert, values: ['t-sub', cwd, 'Guardian', 'x', '{"subagent":{}}', 0, 500] },
        { sql: insert, values: ['t-other', other(), 'Other', 'x', 'cli', 0, 600] },
      ])

    const sessions = await codexSessionStore.recent!({ cwd, homeDir, limit: 10 })
    if (process.platform === 'win32') {
      expect(sessions.map((session) => session.sessionId)).toEqual(['t-new', 't-old'])
      expect(sessions[0]).toEqual({ sessionId: 't-new', title: 'hello codex', updatedAt: new Date(300_000).toISOString() })
    } else {
      expect(sessions.map((session) => session.sessionId)).toEqual(['t-old'])
    }
  })

  it('lists none without a thread index', async () => {
    expect(await codexSessionStore.recent!({ cwd, homeDir, limit: 10 })).toEqual([])
  })
})

describe('OpenCode recent sessions', () => {
  it('lists top-level, unarchived sessions of exactly the cwd', async () => {
    const insert = 'INSERT INTO session (id, directory, parent_id, title, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?)'
    await sqlite(path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db'),
      'CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER)', [
        { sql: insert, values: ['ses_a', cwd, null, 'Fix the form', 1_795_783_471_682, null] },
        { sql: insert, values: ['ses_child', cwd, 'ses_a', 'Subtask', 1_795_783_471_683, null] },
        { sql: insert, values: ['ses_archived', cwd, null, 'Old', 1_795_783_471_684, 1_795_783_471_685] },
        { sql: insert, values: ['ses_other', other(), null, 'Other', 1_795_783_471_686, null] },
      ])

    expect(await openCodeSessionStore.recent!({ cwd, homeDir, limit: 10 })).toEqual([
      { sessionId: 'ses_a', title: 'Fix the form', updatedAt: new Date(1_795_783_471_682).toISOString() },
    ])
  })
})

describe('Antigravity recent sessions', () => {
  it('lists conversations whose workspace is the cwd, newest first, by title or preview', async () => {
    const cache = path.join(homeDir, '.gemini', 'antigravity-cli', 'cache')
    await mkdir(cache, { recursive: true })
    const uri = pathToFileURL(cwd).href
    await writeFile(path.join(cache, 'conversation_metadata.json'), JSON.stringify({ conversations: {
      'c-old': { summary: { Title: 'Casual Greeting', Preview: 'oi', UpdatedAt: '2026-11-27T12:59:55.7852553Z', WorkspaceURIs: [uri] } },
      'c-new': { summary: { Title: '', Preview: 'Responda ok', UpdatedAt: '2026-12-15T13:28:42.212906Z', WorkspaceURIs: [uri] } },
      'c-archived': { summary: { Title: 'Gone', UpdatedAt: '2026-12-16T00:00:00Z', WorkspaceURIs: [uri], Archived: true } },
      'c-other': { summary: { Title: 'Other', UpdatedAt: '2026-12-16T00:00:00Z', WorkspaceURIs: [pathToFileURL(other()).href] } },
    } }))

    expect(await antigravitySessionStore.recent!({ cwd, homeDir, limit: 10 })).toEqual([
      { sessionId: 'c-new', title: 'Responda ok', updatedAt: '2026-12-15T13:28:42.212Z' },
      { sessionId: 'c-old', title: 'Casual Greeting', updatedAt: '2026-11-27T12:59:55.785Z' },
    ])
    // The title reader finds a conversation in the same nested metadata.
    expect(await antigravitySessionStore.title({ homeDir, session: { agentId: 'antigravity', sessionId: 'c-old' } })).toBe('Casual Greeting')
  })
})
