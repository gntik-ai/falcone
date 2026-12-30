import { createContext, useContext, useEffect, useRef, useState, createElement, type ReactNode } from 'react'
import { getFlow } from '../pages/consoleFlowRun/api'

type FlowName = { workspaceId: string; flowId: string; name: string } | null
const FlowNameContext = createContext<{ loaded: FlowName; publish: (value: FlowName) => void }>({ loaded: null, publish: () => {} })

export function FlowNameProvider({ children }: { children: ReactNode }) {
  const [loaded, publish] = useState<FlowName>(null)
  return createElement(FlowNameContext.Provider, { value: { loaded, publish } }, children)
}

export function usePublishedFlowName(workspaceId: string | null, flowId?: string): string | undefined {
  const { loaded } = useContext(FlowNameContext)
  return loaded && loaded.workspaceId === workspaceId && loaded.flowId === flowId ? loaded.name || undefined : undefined
}

export function usePublishFlowName(workspaceId: string, flowId: string, name?: string) {
  const { publish } = useContext(FlowNameContext)
  useEffect(() => {
    if (!name) return
    publish({ workspaceId, flowId, name })
    return () => publish(null)
  }, [workspaceId, flowId, name, publish])
}

export function useFlowName(workspaceId: string, flowId: string): string | undefined {
  const [name, setName] = useState<string>()
  const request = useRef<{ workspaceId: string; flowId: string; promise: ReturnType<typeof getFlow> } | null>(null)
  useEffect(() => {
    let active = true
    if (request.current?.workspaceId !== workspaceId || request.current.flowId !== flowId) {
      request.current = { workspaceId, flowId, promise: getFlow(workspaceId, flowId) }
    }
    void request.current.promise.then((flow) => {
      if (active) setName(flow.name)
    }).catch(() => { /* Keep the fallback when the flow is unavailable. */ })
    return () => { active = false }
  }, [workspaceId, flowId])
  usePublishFlowName(workspaceId, flowId, name)
  return name || undefined
}
