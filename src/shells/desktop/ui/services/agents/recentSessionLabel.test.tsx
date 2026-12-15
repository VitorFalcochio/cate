import { describe, expect, it } from 'vitest'
import { translate } from '@kernel/interaction/contract'
import { recentSessionLabel } from './panelDecorations'

const now = Date.parse('2026-12-15T12:00:00Z')
const en = (text: string, vars?: Readonly<Record<string, string | number>>) => translate('en', text, vars)
const pt = (text: string, vars?: Readonly<Record<string, string | number>>) => translate('pt-BR', text, vars)

describe('recentSessionLabel', () => {
  it('names the agent, the title and how long ago the session changed', () => {
    expect(recentSessionLabel({ agentId: 'codex', sessionId: 's', title: 'Fix   the\nlogin', updatedAt: '2026-12-15T11:15:00Z' }, en, now))
      .toBe('Codex · Fix the login · 45m ago')
    expect(recentSessionLabel({ agentId: 'antigravity', sessionId: 's', title: 'oi', updatedAt: '2026-12-13T12:00:00Z' }, pt, now))
      .toBe('Antigravity · oi · há 2 d')
  })

  it('shortens a long title and does without a missing title or time', () => {
    const label = recentSessionLabel({ agentId: 'claude-code', sessionId: 's', title: 'x'.repeat(100), updatedAt: null }, en, now)
    expect(label).toBe(`Claude Code · ${'x'.repeat(59)}…`)
    expect(recentSessionLabel({ agentId: 'opencode', sessionId: 's', title: null, updatedAt: null }, pt, now)).toBe('OpenCode · Sessão sem título')
  })
})
