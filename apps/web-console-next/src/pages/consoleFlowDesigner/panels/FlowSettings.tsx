// @ts-expect-error The shared ESM helper has no adjacent TypeScript declaration.
import { validNativeRunTimeout } from '../../../../../../packages/internal-contracts/src/flow-native-limits.mjs'
import { Input, SimpleSelect } from '@gntik-ai/ui'
import { useCopy } from '../copy'
import type { FlowDefinition, TaskTypeDescriptor } from '../flows'
import { ExpressionNamesContext } from './ExpressionField'
import { TaskPropertyPanel } from './TaskPropertyPanel'

export function FlowSettings({ definition, taskTypes, onChange, workspaceId }: { definition: FlowDefinition; taskTypes: TaskTypeDescriptor[]; workspaceId?: string; onChange: (definition: FlowDefinition) => void }) {
  const { t } = useCopy()
  const invalidTimeout = definition.timeout !== undefined && !validNativeRunTimeout(definition.timeout)
  return <div className="space-y-3 p-3">
    <h2>{t('flowSettings')}</h2>
    <label className="block">{t('runTimeout')}<Input aria-invalid={invalidTimeout} value={definition.timeout ?? ''} onChange={event => { const next = { ...definition }; if (event.target.value) next.timeout = event.target.value; else delete next.timeout; onChange(next) }} /><span className={invalidTimeout ? "text-xs text-destructive" : "text-xs"}>{t('runTimeoutHint')}</span></label>
    <label className="block">{t('onFailure')}<SimpleSelect clearable={false} value={definition.onFailure?.taskType ?? ''} items={[{ value: '', label: t('noFailureStep') }, ...taskTypes.map(task => ({ value: task.id, label: task.label }))]} onValueChange={value => { const next = { ...definition }; if (value) { let id = definition.onFailure?.id ?? 'on-failure'; while (definition.nodes.some(node => node.id === id)) id += '-handler'; next.onFailure = { id, type: 'task', taskType: value, input: {} }; } else delete next.onFailure; onChange(next) }} /></label>
    {definition.onFailure && <><p>{t('failureExpressions')}</p><ExpressionNamesContext.Provider value={['error']}><TaskPropertyPanel workspaceId={workspaceId} node={definition.onFailure} descriptor={taskTypes.find(task => task.id === definition.onFailure?.taskType)} onChange={onFailure => onChange({ ...definition, onFailure })} /></ExpressionNamesContext.Provider></>}
  </div>
}
