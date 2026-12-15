// What agents add to panel labels and chrome, registered into the client's
// slots by the workspace views: a detected agent's logo and name, its status
// mark, the agent changes pill, the hooks-off warning and the resume menu.

import { useMemo, useState, type ReactNode } from 'react'
import { AlertTriangle, History } from 'lucide-react'
import { clientUi } from '@kernel/interaction'
import type { PanelRecord } from '@workspace/document/contract'
import { panelDefinition } from '@panels/definitions'
import { AGENT_DEFS, type AgentRecentSession } from '@services/agents/contract'
import { useRuntime } from '../../kernel/rpc'
import { useT, type Translate } from '../../kernel/settings'
import { AgentChangesPill } from './AgentChangesPill'
import { AwaitingIndicator } from './indicators'
import { agentInfoTitle } from './panelInfo'
import { useAgentInfoByPanel, useAgentPanelState } from './useAgentPanels'

/** Agent status on every panel label: logo, working shimmer, awaiting-input dot, title. */
export function useAgentPanelDecorations(workspaceId: string): Record<string, {
  logo: string | null
  logoAlt: string | null
  status: ReactNode
  busy: boolean
  retitle: (title: string) => string
}> {
  const info = useAgentInfoByPanel(workspaceId)
  return useMemo(() => {
    const out: ReturnType<typeof useAgentPanelDecorations> = {}
    for (const [panelId, agent] of Object.entries(info)) {
      out[panelId] = {
        logo: agent.logo,
        logoAlt: agent.name,
        status: agent.status === 'waitingForInput' ? <AwaitingIndicator /> : null,
        busy: agent.status === 'running',
        retitle: (title) => agentInfoTitle(title, agent),
      }
    }
    return out
  }, [info])
}

/** The agent changes pill over an execution panel's top-right corner. */
export function AgentChangesOverlay({ workspaceId, record }: { workspaceId: string; record: PanelRecord }) {
  if (!panelDefinition(record.type)?.relation?.execution) return null
  return <AgentChangesPill key={`changes:${record.id}`} workspaceId={workspaceId} panelId={record.id} />
}

/** A warning over a panel's top-right corner while its agent runs without
 *  Cate's hooks; opens the agent settings. */
export function AgentHooksOffOverlay({ workspaceId, record }: { workspaceId: string; record: PanelRecord }) {
  const state = useAgentPanelState(workspaceId, record.id)
  if (!state?.hooksMissing) return null
  return (
    <button type="button" title={`${state.agentName ?? 'This agent'} runs without Cate hooks, so its status and connected panels do not reach Cate`}
      className="inline-flex h-[18px] items-center gap-1 rounded-full bg-surface-3 px-1.5 text-[10px] text-secondary hover:text-primary"
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        clientUi().openSettings('agents')
      }}>
      <AlertTriangle size={11} />
      Hooks off
    </button>
  )
}

const SESSION_TITLE_MAX = 60

function sessionAge(updatedAt: string | null, t: Translate, now = Date.now()): string | null {
  const at = updatedAt ? Date.parse(updatedAt) : NaN
  if (Number.isNaN(at)) return null
  const minutes = Math.max(0, Math.round((now - at) / 60_000))
  if (minutes < 60) return t('{n}m ago', { n: minutes })
  const hours = Math.round(minutes / 60)
  if (hours < 24) return t('{n}h ago', { n: hours })
  return t('{n}d ago', { n: Math.round(hours / 24) })
}

/** One menu line: the agent, the session's title and how long ago it changed. */
export function recentSessionLabel(session: AgentRecentSession, t: Translate, now?: number): string {
  const text = (session.title ?? t('Untitled session')).replace(/\s+/g, ' ').trim()
  const title = text.length > SESSION_TITLE_MAX ? `${text.slice(0, SESSION_TITLE_MAX - 1)}…` : text
  return [AGENT_DEFS[session.agentId].displayName, title, sessionAge(session.updatedAt, t, now)].filter(Boolean).join(' · ')
}

/** Over a terminal no agent runs in: the agent sessions of its folder, for
 *  the person to pick one to resume (Cate resumes on its own only a session
 *  its hooks named). */
export function AgentResumeOverlay({ workspaceId, record }: { workspaceId: string; record: PanelRecord }) {
  const state = useAgentPanelState(workspaceId, record.id)
  const runtime = useRuntime(workspaceId)
  const t = useT()
  const [loading, setLoading] = useState(false)
  if (!runtime || panelDefinition(record.type)?.relation?.execution !== true || state?.present) return null
  const open = async (): Promise<void> => {
    setLoading(true)
    try {
      const sessions = await runtime.agents.recentSessions({ panelId: record.id })
      const picked = await clientUi().showContextMenu(sessions.length === 0
        ? [{ label: 'No agent sessions in this folder', enabled: false }]
        : sessions.map((session, index) => ({ id: String(index), label: recentSessionLabel(session, t) })))
      const session = picked === null ? undefined : sessions[Number(picked)]
      if (session) await runtime.agents.resumeSession({ panelId: record.id, agentId: session.agentId, sessionId: session.sessionId })
    } catch (error) {
      clientUi().showError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }
  return (
    <button type="button" title={t('Resume an agent session')} aria-label={t('Resume an agent session')} disabled={loading}
      className="inline-flex h-[18px] items-center gap-1 rounded-full bg-surface-3 px-1.5 text-[10px] text-secondary hover:text-primary disabled:opacity-50"
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        void open()
      }}>
      <History size={11} />
      {t('Resume')}
    </button>
  )
}
