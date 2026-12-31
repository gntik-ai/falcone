import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
export const flowBase = (workspaceId: string, flowId: string) => `/v1/flows/workspaces/${encodeURIComponent(workspaceId)}/flows/${encodeURIComponent(flowId)}`
export interface StartRow {
  triggerId: string; kind: string; schedule?: string; timezone?: string; topic?: string; paused: boolean
  lastRunKnown?: boolean; nextActionTimes?: string[]; lastExecutionId?: string | null; lastStartedAt?: string | null
}
export interface ScheduleState { paused: boolean; cron: string[]; nextActionTimes: string[]; starts?: StartRow[] }
export interface HookState { hookId: string; triggerId: string; address: string; paused: boolean; lastExecutionId?: string | null; lastStartedAt?: string | null; secret?: string }
export interface PublishedHook { triggerId: string; address: string; secret: string }
export const getSchedule = (workspace: string, flow: string) => requestConsoleSessionJson<ScheduleState>(`${flowBase(workspace, flow)}/schedule`)
export const setSchedulePaused = (workspace: string, flow: string, paused: boolean) => requestConsoleSessionJson<ScheduleState>(`${flowBase(workspace, flow)}/schedule/${paused ? 'pause' : 'resume'}`, { method: 'POST' })
export const getHooks = (workspace: string, flow: string) => requestConsoleSessionJson<{ items: HookState[] }>(`${flowBase(workspace, flow)}/webhooks`)
export const changeHook = (workspace: string, flow: string, hookId: string, action: string) => requestConsoleSessionJson<HookState>(`${flowBase(workspace, flow)}/webhooks/${encodeURIComponent(hookId)}/${action}`, { method: 'POST' })
export const previewSchedule = (workspace: string, flow: string, schedule: string, timezone: string) => requestConsoleSessionJson<{ nextActionTimes: string[] }>(`${flowBase(workspace, flow)}/schedule?${new URLSearchParams({ previewCron: schedule, timezone })}`)
export const getTopics = (workspace: string) => requestConsoleSessionJson<{ items: { name?: string; topicName?: string; topic_name?: string }[] }>(`/v1/events/workspaces/${encodeURIComponent(workspace)}/topics`)
