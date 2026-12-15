import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentConversationMessage } from '../../contract'
import { SAFE_SESSION_ID, exists, forEachJsonlRecord, isoTimestamp, object, sameFolder } from './storeFiles'
import type { AgentRecentQuery, AgentRecentSessionEntry, AgentSessionContext, AgentSessionStore, AgentUsage } from './types'

/**
 * Antigravity CLI (agy 1.5) keeps each conversation under
 *   ~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/
 * and the title its conversation picker shows in
 *   ~/.gemini/antigravity-cli/cache/conversation_metadata.json
 * as `{ <id>: { summary: { Title } } }`.
 */
const cliRoot = (homeDir: string): string => path.join(homeDir, '.gemini', 'antigravity-cli')

function transcriptFile({ session, homeDir }: AgentSessionContext): string | null {
  const { sessionId } = session
  if (!sessionId || !SAFE_SESSION_ID.test(sessionId)) return null
  return path.join(cliRoot(homeDir), 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
}

/** Each conversation's metadata entry, by id: agy 1.5.31 nests them under
 *  `conversations`; older builds kept them at the top level. */
async function metadataEntries(homeDir: string): Promise<Record<string, unknown> | null> {
  try {
    const metadata = object(JSON.parse(await readFile(path.join(cliRoot(homeDir), 'cache', 'conversation_metadata.json'), 'utf8')))
    return object(metadata?.conversations) ?? metadata ?? null
  } catch {
    // Not written yet, or agy is rewriting it; the title tracker retries.
    return null
  }
}

async function title({ session, homeDir }: AgentSessionContext): Promise<string | null> {
  const value = object(object((await metadataEntries(homeDir))?.[session.sessionId])?.summary)?.Title
  return typeof value === 'string' && value.trim() ? value : null
}

const folderOf = (uri: unknown): string | null => {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return null
  try {
    return fileURLToPath(uri)
  } catch {
    return null
  }
}

/** The conversations whose workspace is exactly `cwd`, newest first, from
 *  the metadata agy's own conversation picker reads. */
async function recent({ cwd, homeDir, limit }: AgentRecentQuery): Promise<AgentRecentSessionEntry[]> {
  const entries = await metadataEntries(homeDir)
  if (!entries) return []
  const out: Array<AgentRecentSessionEntry & { at: number }> = []
  for (const [sessionId, value] of Object.entries(entries)) {
    const summary = object(object(value)?.summary)
    if (!summary || !SAFE_SESSION_ID.test(sessionId) || summary.Archived === true || summary.Internal === true) continue
    const folders = Array.isArray(summary.WorkspaceURIs) ? summary.WorkspaceURIs.map(folderOf) : []
    if (!folders.some((folder) => folder !== null && sameFolder(folder, cwd))) continue
    const named = [summary.Title, summary.Preview].find((text): text is string => typeof text === 'string' && text.trim() !== '')
    const updatedAt = isoTimestamp(summary.UpdatedAt) ?? null
    out.push({ sessionId, title: named?.trim() ?? null, updatedAt, at: updatedAt ? Date.parse(updatedAt) : 0 })
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit).map(({ at: _at, ...entry }) => entry)
}

/** A user step wraps the typed prompt in <USER_REQUEST> next to metadata the
 *  CLI adds (local time, setting changes); only the prompt is shown. */
function userRequest(content: string): string {
  const match = content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/)
  return (match ? match[1] : content).trim()
}

/**
 * transcript_full.jsonl holds one step per line: `USER_INPUT` steps from the
 * user (`source: USER_EXPLICIT`) and `PLANNER_RESPONSE` steps carrying the
 * model's visible reply in `content`. System messages, tool steps and empty
 * planner steps (a tool call without text) are skipped.
 */
async function conversation(context: AgentSessionContext): Promise<AgentConversationMessage[] | null> {
  const file = transcriptFile(context)
  if (!file) return null
  const messages: AgentConversationMessage[] = []
  const ok = await forEachJsonlRecord(file, (record) => {
    if (typeof record.content !== 'string') return
    let role: AgentConversationMessage['role']
    let text: string
    if (record.type === 'USER_INPUT' && record.source === 'USER_EXPLICIT') {
      role = 'user'
      text = userRequest(record.content)
    } else if (record.type === 'PLANNER_RESPONSE') {
      role = 'assistant'
      text = record.content.trim()
    } else {
      return
    }
    if (!text) return
    const createdAt = isoTimestamp(record.created_at)
    messages.push({ role, text, ...(createdAt ? { createdAt } : {}) })
  })
  return ok ? messages : null
}

async function files(context: AgentSessionContext): Promise<string[]> {
  const file = transcriptFile(context)
  return file && await exists(file) ? [file] : []
}

const antigravityUsage: AgentUsage = {
  source: {
    kind: 'none',
    location: (homeDir) => path.join(cliRoot(homeDir), 'brain'),
    note: async () => 'Antigravity token counts are not read yet.',
  },
}

export const antigravitySessionStore: AgentSessionStore = { title, conversation, files, recent, usage: antigravityUsage }
