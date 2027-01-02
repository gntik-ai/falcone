import { useCopy } from '../copy'
// Per-node property panel dispatcher (change: add-console-flow-designer).
//
// Shown when a node is selected on the canvas; dispatches to a per-type form. Every
// input is a controlled component writing straight into the in-memory DSL model via
// `onChangeDsl` (no save is triggered).
import { useId, useState } from 'react'

import { MapPanel } from './MapPanel'
import { ApprovalExtensions } from './ApprovalExtensions'
import { ExpressionField, StepIdsContext, ExpressionNamesContext } from './ExpressionField'
import { TaskPropertyPanel } from './TaskPropertyPanel'
import type { FlowCanvasNode } from '../flowGraphModel'
import { DesignerButton as Button } from '../controls'
import { Input, SimpleSelect, Text } from '@gntik-ai/ui'
import { Field, FieldLabel as Label } from '@gntik-ai/ui'
import type {
  ApprovalNode,
  BranchNode,
  FlowNode,
  SubFlowNode,
  TaskNode,
  TaskTypeDescriptor,
  WaitNode
} from '../flows'

const ISO8601_DURATION = /^P(?!$)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(?:\.\d+)?S)?)?$/

interface NodePropertyPanelProps {
  node: FlowCanvasNode
  taskTypes: TaskTypeDescriptor[]
  errorStepIds?: string[]
  // Further expressions offered in the expression fields.
  suggestions?: string[]
  stepIds: string[]
  onChangeDsl: (nodeId: string, next: FlowNode) => void
  workspaceId?: string
}

function BranchPanel({ node, onChange }: { node: BranchNode; onChange: (next: BranchNode) => void }) {
  const { t } = useCopy()
  const arms = node.arms ?? []
  const setArmWhen = (index: number, when: string) => {
    onChange({ ...node, arms: arms.map((arm, i) => (i === index ? { ...arm, when } : arm)) })
  }
  const addArm = () => {
    onChange({ ...node, arms: [...arms, { when: '', next: '' }] })
  }
  const removeArm = (index: number) => {
    onChange({ ...node, arms: arms.filter((_, i) => i !== index) })
  }
  return (
    <div className="space-y-3" data-testid="branch-property-panel">
      {arms.map((arm, index) => (
        <div key={index} className="space-y-1 rounded-lg border border-border p-2">
          <ExpressionField
            label={t('armCondition', { index: index + 1 })}
            value={arm.when}
            onChange={(when) => setArmWhen(index, when)}
          />
          <p className="font-mono text-xs text-muted-foreground">
            {t('nextNode', { next: arm.next || t('connectCanvas') })}
          </p>
          <Button size="sm" variant="ghost" onClick={() => removeArm(index)}>
            {t('removeArm')}
          </Button>
        </div>
      ))}
      <Button size="sm" variant="secondary" onClick={addArm}>
        {t('addArm')}
      </Button>
      <p className="text-xs text-muted-foreground">
        {t('branchHelp')}
      </p>
    </div>
  )
}

function WaitPanel({ node, onChange }: { node: WaitNode; onChange: (next: WaitNode) => void }) {
  const { t } = useCopy()
  const id = useId()
  const invalid = Boolean(node.duration) && !ISO8601_DURATION.test(node.duration)
  return (
    <div className="space-y-1" data-testid="wait-property-panel">
      <Label htmlFor={id}>{t('duration')}</Label>
      <Input
        id={id}
        placeholder={t('durationPlaceholder')}
        value={node.duration ?? ''}
        onChange={(event) => onChange({ ...node, duration: event.target.value })}
        aria-invalid={invalid}
        className={invalid ? 'border-destructive font-mono' : 'font-mono'}
      />
      {invalid ? (
        <p className="text-xs text-destructive">{t('durationError')}</p>
      ) : null}
    </div>
  )
}

function ApprovalPanel({ node, onChange }: { node: ApprovalNode; onChange: (next: ApprovalNode) => void }) {
  const { t } = useCopy()
  const idBase = useId()
  const canonical = JSON.stringify(node.approvers ?? [])
  const [draft, setDraft] = useState({ nodeId: node.id, canonical, text: (node.approvers ?? []).join(', ') })
  // Preserve separators and spaces while typing, but follow external definition changes.
  if (draft.nodeId !== node.id || draft.canonical !== canonical) {
    setDraft({ nodeId: node.id, canonical, text: (node.approvers ?? []).join(', ') })
  }
  return (
    <div className="space-y-3" data-testid="approval-property-panel">
      <Field invalid={false} className="space-y-1">
        <Label htmlFor={`${idBase}-approvers`}>{t('approvers')}</Label>
        <Text variant="supporting" id={`${idBase}-approvers-hint`}>{t('approversHint')}</Text>
        <Input
          id={`${idBase}-approvers`}
          aria-describedby={`${idBase}-approvers-hint`}
          value={draft.text}
          onChange={(event) => {
            const approvers = event.target.value
              .split(',')
              .map((entry) => entry.trim())
              .filter(Boolean)
            setDraft({ nodeId: node.id, canonical: JSON.stringify(approvers), text: event.target.value })
            const next: ApprovalNode = { ...node }
            if (approvers.length > 0) next.approvers = approvers
            else delete next.approvers
            onChange(next)
          }}
        />
      </Field>
      <Field invalid={false} className="space-y-1">
        <Label htmlFor={`${idBase}-timeout`}>{t('timeout')}</Label>
        <Input
          id={`${idBase}-timeout`}
          placeholder={t('timeoutPlaceholder')}
          value={node.timeout ?? ''}
          onChange={(event) => {
            const next: ApprovalNode = { ...node }
            if (event.target.value) next.timeout = event.target.value
            else {
              delete next.timeout
              delete next.onTimeout
            }
            onChange(next)
          }}
          className="font-mono"
        />
      </Field>
      <Field invalid={false} className="space-y-1">
        <Label htmlFor={`${idBase}-on-timeout`}>{t('onTimeout')}</Label>
        <SimpleSelect id={`${idBase}-on-timeout`} value={node.onTimeout ?? 'fail'} defaultValue="fail" clearable={false} size="md" placeholder={t('onTimeoutFail')}
          items={[{ value: 'fail', label: t('onTimeoutFail') }, { value: 'reject', label: t('onTimeoutReject') }]}
          onValueChange={(value) => {
            const next: ApprovalNode = { ...node }
            // The default is left out of the definition.
            if (value === 'reject') next.onTimeout = 'reject'
            else delete next.onTimeout
            onChange(next)
          }} />
      </Field>
      <ApprovalExtensions node={node} onChange={onChange} />
    </div>
  )
}

export function SubFlowPanel({ node, onChange }: { node: SubFlowNode; onChange: (next: SubFlowNode) => void }) {
  const { t } = useCopy()
  const idBase = useId()
  const [inputName, setInputName] = useState('')
  return (
    <div className="space-y-3" data-testid="sub-flow-property-panel">
      <Field invalid={false} className="space-y-1">
        <Label htmlFor={`${idBase}-flow`}>{t('flowId')}</Label>
        <Input
          id={`${idBase}-flow`}
          value={node.flowId ?? ''}
          onChange={(event) => onChange({ ...node, flowId: event.target.value })}
          className="font-mono"
        />
      </Field>
      <Field invalid={false} className="space-y-1">
        <Label htmlFor={`${idBase}-version`}>{t('flowVersion')}</Label>
        <Input
          id={`${idBase}-version`}
          value={node.flowVersion ?? ''}
          onChange={(event) => { const next = { ...node }; if (event.target.value) next.flowVersion = event.target.value; else delete next.flowVersion; onChange(next) }}
          className="font-mono"
        />
      </Field>
      <p className="text-xs">{t('subFlowInputHint')}</p>
      {Object.entries(node.input ?? {}).map(([key, value]) => <div key={key} className="space-y-1">
        {typeof value === 'string' ? (
          <ExpressionField template label={t('subFlowInputKey', { key })} value={value} onChange={value => onChange({ ...node, input: { ...node.input, [key]: value } })} />
        ) : (
          <label className="block">{t('subFlowInputKey', { key })}<Input value={JSON.stringify(value)} readOnly className="font-mono" /></label>
        )}
        <Button variant="ghost" onClick={() => { const input = { ...node.input }; delete input[key]; onChange({ ...node, input }) }}>{t('removeInput')}</Button>
      </div>)}
      <label className="block">{t('inputName')}<Input value={inputName} onChange={event => setInputName(event.target.value)} /></label>
      <Button variant="secondary" disabled={!inputName.trim() || Object.hasOwn(node.input ?? {}, inputName.trim())} onClick={() => { onChange({ ...node, input: { ...node.input, [inputName.trim()]: '' } }); setInputName('') }}>{t('addInput')}</Button>
    </div>
  )
}

export function NodePropertyPanel({ node, taskTypes, stepIds, errorStepIds = [], suggestions = [], onChangeDsl, workspaceId }: NodePropertyPanelProps) {
  const { t, i18n } = useCopy()
  const nameId = useId()
  const dsl = node.data.dsl
  const apply = (next: FlowNode) => onChangeDsl(node.id, next)

  return (
    <StepIdsContext.Provider value={stepIds}>
    <ExpressionNamesContext.Provider value={[...errorStepIds.map(id => `nodes.${id}.error.code`), ...suggestions]}>
    <div data-testid="node-property-panel" className="space-y-4 overflow-y-auto p-3">
      <div>
        <h2 id="flow-inspector-heading" tabIndex={-1} className="text-sm font-semibold focus-visible:outline-2 focus-visible:outline-focus-ring">
          {t('inspectorTitle', { type: t(`nodeTypes.${dsl.type}`) })}
        </h2>
        <div className="truncate font-mono text-xs text-muted-foreground" title={node.id}>
          {node.id}
        </div>
      </div>
      <Field invalid={false} className="space-y-1">
        <Label htmlFor={nameId}>{t('name')}</Label>
        <Input
          id={nameId}
          value={dsl.name ?? ''}
          onChange={(event) => {
            const next = { ...dsl } as FlowNode
            if (event.target.value) next.name = event.target.value
            else delete next.name
            apply(next)
          }}
        />
      </Field>
      {['task', 'sub-flow', 'map', 'approval'].includes(dsl.type) && <Field invalid={false} className="space-y-1">
        <Label htmlFor={`${nameId}-on-error`}>{t('ifStepFails')}</Label>
        <select className="w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-focus-ring" id={`${nameId}-on-error`} value={dsl.onError?.next ?? ''} aria-describedby={`${nameId}-on-error-help`} onChange={event => {
          const next = { ...dsl }
          if (event.target.value) next.onError = { next: event.target.value }
          else delete next.onError
          apply(next)
        }}>
          <option value="">{t('noErrorExit')}</option>
          {dsl.onError && !stepIds.filter(id => id !== dsl.id).includes(dsl.onError.next) && <option value={dsl.onError.next}>{t('missingErrorTarget', { target: dsl.onError.next })}</option>}
          {stepIds.filter(id => id !== dsl.id).map(id => <option key={id} value={id}>{id}</option>)}
        </select>
        <p id={`${nameId}-on-error-help`} className="text-xs text-muted-foreground">{t('errorExitHelp')}</p>
      </Field>}
      {dsl.type === 'task' ? (
        <TaskPropertyPanel
          node={dsl as TaskNode}
          descriptor={taskTypes.find((descriptor) => descriptor.id === (dsl as TaskNode).taskType)}
          onChange={apply}
          workspaceId={workspaceId}
        />
      ) : null}
      {dsl.type === 'map' ? <MapPanel workspaceId={workspaceId} node={dsl} taskTypes={taskTypes} onChange={apply} /> : null}
      {dsl.type === 'branch' ? <BranchPanel node={dsl as BranchNode} onChange={apply} /> : null}
      {dsl.type === 'wait' ? <WaitPanel node={dsl as WaitNode} onChange={apply} /> : null}
      {dsl.type === 'approval' ? <ApprovalPanel node={dsl as ApprovalNode} onChange={apply} /> : null}
      {dsl.type === 'sub-flow' ? <SubFlowPanel node={dsl as SubFlowNode} onChange={apply} /> : null}
    </div>
    </ExpressionNamesContext.Provider>
    </StepIdsContext.Provider>
  )
}
