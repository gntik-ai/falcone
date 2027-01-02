import { useContext } from 'react'
import { Input, SimpleSelect } from '@gntik-ai/ui'
import { useCopy } from '../copy'
import type { MapNode, TaskTypeDescriptor } from '../flows'
import { ExpressionField, ExpressionNamesContext } from './ExpressionField'
import { TaskPropertyPanel } from './TaskPropertyPanel'
import { SubFlowPanel } from './NodePropertyPanel'

export function MapPanel({ node, taskTypes, onChange, workspaceId }: { node: MapNode; taskTypes: TaskTypeDescriptor[]; workspaceId?: string; onChange: (node: MapNode) => void }) {
  const { t } = useCopy()
  const expressionNames = useContext(ExpressionNamesContext)
  return <div className="space-y-3">
    <ExpressionField template label={t('collection')} value={node.collection ?? ''} onChange={collection => onChange({ ...node, collection })} />
    {(['maxItems', 'maxConcurrency'] as const).map(field => <label key={field} className="block">{t(field)}<Input aria-invalid={!Number.isInteger(node[field]) || node[field] < 1 || node[field] > (field === 'maxItems' ? 200 : 10)} type="number" min={1} max={field === 'maxItems' ? 200 : 10} value={node[field] ?? ''} onChange={event => onChange({ ...node, [field]: Number(event.target.value) })} /><span className="text-xs">{t(field === 'maxItems' ? 'maxItemsHint' : 'maxConcurrencyHint')}</span></label>)}
    <label className="block">{t('failurePolicy')}<SimpleSelect clearable={false} value={node.failurePolicy?.mode} items={(['fail-fast', 'continue'] as const).map(value => ({ value, label: t(`failureModes.${value}`) }))} onValueChange={value => onChange({ ...node, failurePolicy: { mode: value as 'continue' | 'fail-fast' } })} /></label>
    <label className="block">{t('body')}<SimpleSelect clearable={false} value={node.body?.type} items={(['task', 'sub-flow'] as const).map(value => ({ value, label: t(`nodeTypes.${value}`) }))} onValueChange={value => onChange({ ...node, body: value === 'sub-flow' ? { id: node.body?.id ?? `${node.id}-body`, type: 'sub-flow', flowId: '', input: { item: '${item}', index: '${index}' } } : { id: node.body?.id ?? `${node.id}-body`, type: 'task', taskType: 'http.request', input: {} } })} /></label>
    {node.body?.type === 'task' && <label className="block">{t('bodyTask')}<SimpleSelect clearable={false} value={node.body.taskType} items={taskTypes.map(task => ({ value: task.id, label: task.label }))} onValueChange={taskType => onChange({ ...node, body: { id: node.body?.id ?? `${node.id}-body`, type: 'task', taskType: taskType ?? 'http.request', input: {} } })} /></label>}
    <p>{t('loopExpressions')}</p>
    <ExpressionNamesContext.Provider value={[...expressionNames, 'item', 'index']}>{node.body?.type === 'task' ? <TaskPropertyPanel workspaceId={workspaceId} node={node.body} descriptor={taskTypes.find(item => node.body?.type === 'task' && item.id === node.body.taskType)} onChange={body => onChange({ ...node, body })} /> : node.body?.type === 'sub-flow' ? <SubFlowPanel node={node.body} onChange={body => onChange({ ...node, body })} /> : null}</ExpressionNamesContext.Provider>
  </div>
}
