import { useCopy } from '../copy'
// Property panel for task nodes (change: add-console-flow-designer).
//
// Form fields are generated from the matching TaskTypeDescriptor.inputSchema (JSON
// Schema). Per design.md D5 only the types the DSL actually needs are rendered:
// string, number, boolean, and enum (select). Properties annotated with
// `x-falcone-expression: true` render as expression inputs with FLW-E005 feedback.
import { useEffect, useId, useState } from 'react'

import { connectionName, listConnections, type Connection } from '../../consoleAiProvider/api'

import { ExpressionField } from './ExpressionField'
import { RetryPolicyEditor } from './RetryPolicyEditor'
import { Checkbox } from '@gntik-ai/ui'
import { Input } from '@gntik-ai/ui'
import { Field, FieldLabel as Label } from '@gntik-ai/ui'
import { SimpleSelect } from '@gntik-ai/ui'
import type {
  JsonSchemaProperty,
  RetryPolicy,
  TaskNode as TaskDslNode,
  TaskTypeDescriptor
} from '../flows'

interface TaskPropertyPanelProps {
  node: TaskDslNode
  descriptor: TaskTypeDescriptor | undefined
  onChange: (next: TaskDslNode) => void
  workspaceId?: string
}

// The AI step's connection. No value means the workspace's default connection.
function ConnectionField({ workspaceId, value, onChange }: { workspaceId: string; value: string; onChange: (value: unknown) => void }) {
  const { t } = useCopy()
  const id = useId()
  const [connections, setConnections] = useState<Connection[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let current = true
    setConnections(null); setFailed(false)
    listConnections(workspaceId).then(
      (items) => { if (current) setConnections(items) },
      () => { if (current) setFailed(true) })
    return () => { current = false }
  }, [workspaceId])

  const items = (connections ?? []).map((connection) => ({ value: connection.connectionId, label: connectionName(connection) }))
  // A stored value stays selectable, so opening the step never changes it.
  if (value && !items.some((item) => item.value === value)) items.push({ value, label: connections ? t('connectionMissing', { id: value }) : value })

  return (
    <Field invalid={false} className="space-y-1">
      <Label htmlFor={id}>{t('connection')}</Label>
      <SimpleSelect id={id} value={value} defaultValue="" clearable={false} size="md" placeholder={t('defaultConnection')}
        items={[{ value: '', label: t('defaultConnection') }, ...items]}
        onValueChange={(next) => onChange(next || undefined)} />
      <p className="text-xs text-muted-foreground">{t(failed ? 'connectionsFailed' : 'connectionHelp')}</p>
    </Field>
  )
}

function SchemaField({
  name,
  schema,
  required,
  value,
  onChange
}: {
  name: string
  schema: JsonSchemaProperty
  required: boolean
  value: unknown
  onChange: (value: unknown) => void
}) {
  const { t } = useCopy()
  const id = useId()
  const label = t('schemaLabel', { name, required: required ? t('required') : '' })

  if (schema['x-falcone-expression'] === true) {
    return (
      <ExpressionField
        template
        label={label}
        value={typeof value === 'string' ? value : ''}
        onChange={onChange}
        description={schema.description}
      />
    )
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return (
      <Field invalid={false} className="space-y-1">
        <Label htmlFor={id}>{label}</Label>
        <SimpleSelect id={id} value={typeof value === 'string' ? value : ''} defaultValue="" clearable={false} size="md" placeholder={t('unset')}
          items={[{ value: '', label: t('unset') }, ...schema.enum.map((option) => ({ value: String(option), label: String(option) }))]}
          onValueChange={(value) => onChange(value === '' ? undefined : value)} />
        {schema.description ? <p className="text-xs text-muted-foreground">{schema.description}</p> : null}
      </Field>
    )
  }

  if (schema.type === 'boolean') {
    return (
      <Field invalid={false} className="flex items-center gap-2">
        <Checkbox
          id={id}
          checked={value === true}
          onCheckedChange={(checked) => onChange(checked)}
        />
        <Label htmlFor={id}>{label}</Label>
      </Field>
    )
  }

  if (schema.type === 'number' || schema.type === 'integer') {
    return (
      <Field invalid={false} className="space-y-1">
        <Label htmlFor={id}>{label}</Label>
        <Input
          id={id}
          inputMode="decimal"
          value={value === undefined || value === null ? '' : String(value)}
          onChange={(event) => {
            const text = event.target.value
            if (text.trim() === '') {
              onChange(undefined)
              return
            }
            const parsed = Number(text)
            if (Number.isFinite(parsed)) onChange(schema.type === 'integer' ? Math.trunc(parsed) : parsed)
          }}
        />
        {schema.description ? <p className="text-xs text-muted-foreground">{schema.description}</p> : null}
      </Field>
    )
  }

  // Default: string input.
  return (
    <Field invalid={false} className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={typeof value === 'string' ? value : ''}
        onChange={(event) => onChange(event.target.value === '' ? undefined : event.target.value)}
      />
      {schema.description ? <p className="text-xs text-muted-foreground">{schema.description}</p> : null}
    </Field>
  )
}

export function TaskPropertyPanel({ node, descriptor, onChange, workspaceId }: TaskPropertyPanelProps) {
  const { t, i18n } = useCopy()
  const properties = descriptor?.inputSchema?.properties ?? {}
  const required = new Set(descriptor?.inputSchema?.required ?? [])

  const setInput = (name: string, value: unknown) => {
    const input = { ...(node.input ?? {}) }
    if (value === undefined) {
      delete input[name]
    } else {
      input[name] = value
    }
    onChange({ ...node, input })
  }

  const setRetryPolicy = (retryPolicy: RetryPolicy | undefined) => {
    const next: TaskDslNode = { ...node }
    if (retryPolicy === undefined) {
      delete next.retryPolicy
    } else {
      next.retryPolicy = retryPolicy
    }
    onChange(next)
  }

  return (
    <div data-testid="task-property-panel" className="space-y-3">
      <div className="text-xs text-muted-foreground">
        {t('taskType', { type: node.taskType })}
      </div>
      {descriptor === undefined ? (
        <p className="text-xs text-destructive">
          {t('unknownTask')}
        </p>
      ) : null}
      {Object.entries(properties).map(([name, schema]) => name === 'connectionId' && node.taskType.startsWith('llm.') && workspaceId ? (
        <ConnectionField key={name} workspaceId={workspaceId} value={typeof node.input?.[name] === 'string' ? String(node.input[name]) : ''} onChange={(value) => setInput(name, value)} />
      ) : (
        <SchemaField
          key={name}
          name={name}
          schema={schema}
          required={required.has(name)}
          value={node.input?.[name]}
          onChange={(value) => setInput(name, value)}
        />
      ))}
      <RetryPolicyEditor value={node.retryPolicy} onChange={setRetryPolicy} />
    </div>
  )
}
