import { usePublishFlowName } from '../../shell/useFlowName'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { applyEdgeChanges, applyNodeChanges, Background, Controls, ReactFlow, useReactFlow, useStoreApi, type Connection, type EdgeChange, type IsValidConnection, type Edge, type Node, type NodeChange, type AriaLabelConfig, type OnConnectEnd } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, Badge, CanvasLayout, EmptyState, Link, StatusTag, Tabs, TabsList, TabsTab, Text, useTheme } from '@gntik-ai/ui'
import { PageHeader } from '@gntik-ai/blocks'
import { FlowYamlEditor, type FlowEditorValidity } from './FlowYamlEditor'
import { FLOW_PALETTE_DRAG_MIME, FlowPalette, FlowProblemsPanel, FlowRunTriggerButton, Callout, Loading, LoadFailure, failureFrom, useNotify, useErrorMessage, type FlowProblem, type Failure } from './chrome'
import { DesignerButton as Button, focus } from './controls'
import { useCopy } from './copy'
import { evaluateConnection } from './connectionRules'
import { definitionToEdges, definitionToNodes, nodesToDefinition, type FlowCanvasEdge, type FlowCanvasNode, type FlowCanvasNodeData, type FlowEdgeKind } from './flowGraphModel'
import { flowNodeTypes } from './nodes/nodeTypes'
import { FlowSettings } from './panels/FlowSettings'
import { NodePropertyPanel } from './panels/NodePropertyPanel'
import { approvalValueExpressions } from './approvalSuggestions'
import { groupErrorsByNode, validateFlowSemantics } from './semanticValidation'
import { parseYamlToFlow, serializeFlowToYaml } from './yaml-serialiser'
import type { ViewMode } from './view-sync'
import { getFlow, isFlowApiError, publishFlow, updateFlowDraft, type FlowDefinitionRecord } from './api'
import type { FlowDefinition, FlowNode, TaskTypeDescriptor, ValidationError } from './flows'
import { describeFlowValidationError } from './validation-errors'
import { DeleteFlowAction } from './DeleteFlowAction'
import { PublishedStarts } from '../flowStarts/PublishedStarts'
import type { PublishedHook } from '../flowStarts/api'
import { TriggerPanel, currentStartDrafts, invalidStartDrafts, type StartDrafts } from '../flowStarts/TriggerPanel'
import './page.css'

type DesignerNode = Node<FlowCanvasNodeData>

function definitionSnapshot(definition: FlowDefinition): string {
  // Compare the same canvas projection, including generated layout for older drafts.
  const projected = nodesToDefinition(definition, definitionToNodes(definition), definitionToEdges(definition))
  return JSON.stringify(projected, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value
  )
}

function emptyDefinition(name: string): FlowDefinition {
  return { apiVersion: 'v1.0', name, nodes: [] }
}

// Fresh drafts may arrive as `definition: {}`; normalize the authoring projection shape only.
function normalizeDefinition(
  definition: Partial<FlowDefinition> | undefined,
  name: string
): FlowDefinition {
  if (!definition || typeof definition !== 'object') return emptyDefinition(name)
  return {
    ...emptyDefinition(name),
    ...definition,
    apiVersion: definition.apiVersion === 'v1.1' ? 'v1.1' : 'v1.0',
    name: typeof definition.name === 'string' && definition.name.trim() ? definition.name : name,
    nodes: Array.isArray(definition.nodes) ? definition.nodes : []
  }
}

function nodeDisplayLabel(dsl: FlowNode): string {
  if (dsl.name && dsl.name.trim()) return dsl.name
  if (dsl.type === 'task') return dsl.taskType
  if (dsl.type === 'sub-flow') return dsl.flowVersion ? `${dsl.flowId}@${dsl.flowVersion}` : dsl.flowId
  return dsl.type
}

// Derive the DSL edge kind for a freshly drawn connection from the source node type and
// the source handle id (must mirror the handle ids rendered by the node components and
// the kinds consumed by flowGraphModel.ts::rebuildNodeEdges).
function connectionKind(
  sourceType: string | undefined,
  sourceHandle: string | null | undefined
): { kind: FlowEdgeKind; armIndex?: number } {
  if (sourceType === 'branch') {
    if (sourceHandle && sourceHandle.startsWith('arm-')) {
      return { kind: 'arm', armIndex: Number(sourceHandle.slice(4)) }
    }
    return { kind: 'default' }
  }
  if (sourceHandle === 'onError') return { kind: 'onError' }
  if (sourceType === 'parallel' && sourceHandle === 'branches') return { kind: 'branch' }
  if (sourceType === 'sequence' && sourceHandle === 'steps') return { kind: 'step' }
  return { kind: 'next' }
}

export function DesignerSurface({ workspaceId, flowId }: { workspaceId: string; flowId: string }) {
  const { resolved: theme } = useTheme()
  const { t, i18n } = useCopy()
  const notify = useNotify(), errorMessage = useErrorMessage()
  const [loadFailure, setLoadFailure] = useState<Failure | null>(null)
  const initialRequest = useRef<Promise<FlowDefinitionRecord> | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(() => typeof matchMedia !== 'undefined' ? matchMedia('(min-width: 1024px)').matches : true)
  const [inspectorOpen, setInspectorOpen] = useState(() => typeof matchMedia !== 'undefined' ? matchMedia('(min-width: 1024px)').matches : true)
  const [consoleOpen, setConsoleOpen] = useState(true)
  const operation = useRef(false)
  const pendingFocus = useRef<string | null>(null)
  const { screenToFlowPosition, deleteElements } = useReactFlow()
  const savedDefinition = useRef<string>('')
  const flowStore = useStoreApi()
  const canvasRef = useRef<HTMLDivElement | null>(null)

  const history = useRef<{ entries: FlowDefinition[]; index: number }>({ entries: [], index: -1 })
  const historyTextField = useRef<Element | null>(null)
  const [, refreshHistory] = useState(0)

  const [record, setRecord] = useState<FlowDefinitionRecord | null>(null)
  usePublishFlowName(workspaceId, flowId, record?.name)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [nodes, setNodes] = useState<DesignerNode[]>([])
  const [edges, setEdges] = useState<Edge[]>([])
  const [taskTypes, setTaskTypes] = useState<TaskTypeDescriptor[]>([])
  const [serverErrors, setServerErrors] = useState<ValidationError[]>([])
  const [interactionProblems, setInteractionProblems] = useState<FlowProblem[]>([])
  const [dirty, setDirty] = useState(false)
  const [startDrafts, setStartDrafts] = useState<StartDrafts>({})
  const [saving, setSaving] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [savedAt, setSavedAt] = useState<string | null>(null)
  const [publishedHooks, setPublishedHooks] = useState<PublishedHook[]>([])
  const [startsRefresh, setStartsRefresh] = useState(0)
  const [publishedVersion, setPublishedVersion] = useState<number | null>(null)

  // YAML view state. The canvas and YAML are two views of one canonical document; YAML edits
  // are flushed back into the canvas node/edge model on a valid switch (see flushYamlToCanvas).
  const [viewMode, setViewMode] = useState<ViewMode>('canvas')
  const [yamlText, setYamlText] = useState<string>('')
  const [yamlValidity, setYamlValidity] = useState<FlowEditorValidity>({
    parseable: true,
    valid: true,
    markers: []
  })

  const baseDefinition: FlowDefinition = useMemo(
    () => normalizeDefinition(record?.definition, record?.name ?? flowId),
    [record, flowId]
  )

  const resetFromRecord = useCallback((loaded: FlowDefinitionRecord) => {
    const definition = normalizeDefinition(loaded.definition, loaded.name || loaded.flowId)
    history.current = { entries: [], index: -1 }
    savedDefinition.current = definitionSnapshot(definition)
    setStartDrafts({})
    setRecord(loaded)
    setPublishedVersion(loaded.publishedVersion ?? null)
    setNodes(definitionToNodes(definition) as DesignerNode[])
    setEdges(definitionToEdges(definition) as Edge[])
    setServerErrors([])
    setInteractionProblems([])
    setDirty(false)
    setYamlText(serializeFlowToYaml(definition, loaded.definitionYaml ?? undefined))
    setYamlValidity({ parseable: true, valid: true, markers: [] })
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    setLoadFailure(null)
    try {
      const loaded = await getFlow(workspaceId, flowId)
      resetFromRecord(loaded)
      return true
    } catch (error) {
      setLoadFailure(failureFrom(error)); setLoadError(errorMessage(error, 'errorDescription')); notify(errorMessage(error, 'errorDescription'), true)
      return false
    } finally {
      setLoading(false)
    }
  }, [workspaceId, flowId, resetFromRecord, errorMessage, notify])

  useEffect(() => {
    let active = true
    if (!initialRequest.current) initialRequest.current = getFlow(workspaceId, flowId)
    void initialRequest.current.then((loaded) => { if (active) resetFromRecord(loaded) }).catch((error: unknown) => {
      if (active) { setLoadFailure(failureFrom(error)); setLoadError(errorMessage(error, 'errorDescription')); notify(errorMessage(error, 'errorDescription'), true) }
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [workspaceId, flowId, resetFromRecord])

  // Project the live canvas back to the DSL: this is exactly what a save would persist.
  const currentDefinition = useMemo(
    () =>
      nodesToDefinition(
        nodes.some(node => node.type === 'map') ? { ...baseDefinition, apiVersion: 'v1.1' } : baseDefinition,
        nodes as unknown as FlowCanvasNode[],
        edges as unknown as FlowCanvasEdge[]
      ),
    [baseDefinition, nodes, edges]
  )

  // Keep complete documents so undo restores both exits and expression references together.
  useEffect(() => {
    if (loading || !record || viewMode !== 'canvas' || nodes.some(node => node.dragging)) return
    const state = history.current
    if (state.index >= 0 && definitionSnapshot(state.entries[state.index]) === definitionSnapshot(currentDefinition)) return
    const active = document.activeElement
    const textField = active?.matches('input:not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable="true"]') ? active : null
    const replace = textField !== null && historyTextField.current === textField
    historyTextField.current = textField
    state.entries = [...state.entries.slice(0, state.index + (replace ? 0 : 1)), structuredClone(currentDefinition)].slice(-100)
    state.index = state.entries.length - 1
    refreshHistory(value => value + 1)
  }, [currentDefinition, loading, record, viewMode, nodes])

  useEffect(() => {
    const endTextEdit = () => { historyTextField.current = null }
    document.addEventListener('focusout', endTextEdit)
    return () => document.removeEventListener('focusout', endTextEdit)
  }, [])

  const restoreHistory = useCallback((direction: -1 | 1) => {
    if (viewMode !== 'canvas' || saving || publishing) return
    const state = history.current
    const index = state.index + direction
    if (index < 0 || index >= state.entries.length) return
    state.index = index
    historyTextField.current = null
    const definition = structuredClone(state.entries[index])
    setRecord(current => current ? { ...current, definition } : current)
    setNodes(current => {
      const selectedIds = new Set(current.filter(node => node.selected).map(node => node.id))
      return (definitionToNodes(definition) as DesignerNode[]).map(node => ({ ...node, selected: selectedIds.has(node.id) }))
    })
    setEdges(definitionToEdges(definition) as Edge[])
    setServerErrors([])
    setInteractionProblems([])
    setDirty(definitionSnapshot(definition) !== savedDefinition.current)
    refreshHistory(value => value + 1)
  }, [viewMode, saving, publishing])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'z' || viewMode !== 'canvas') return
      const target = event.target
      if (!(target instanceof Element) || !target.closest('[data-testid="console-flow-designer-page"]') || target.closest('input, textarea, [contenteditable="true"]')) return
      event.preventDefault()
      restoreHistory(event.shiftKey ? 1 : -1)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [restoreHistory, viewMode])

  // Seed / refresh the YAML buffer from the canvas whenever the editor is not the active
  // editing surface, so opening the YAML view always reflects the current canvas (canonical,
  // comment-free serialisation).
  useEffect(() => {
    if (viewMode === 'canvas') {
      setYamlText(previous => serializeFlowToYaml(currentDefinition, previous))
    }
  }, [viewMode, currentDefinition])

  const taskTypeIds = useMemo(
    () => (taskTypes.length > 0 ? taskTypes.map((descriptor) => descriptor.id) : undefined),
    [taskTypes]
  )

  // Flush a (valid) YAML buffer back into the canvas node/edge model. Returns false when the
  // YAML is syntactically invalid so the caller can block a view switch and warn.
  const flushYamlToCanvas = useCallback((): boolean => {
    try {
      const definition = parseYamlToFlow(yamlText)
      setRecord(current => current ? { ...current, definition } : current)
      setNodes(definitionToNodes(definition) as DesignerNode[])
      setEdges(definitionToEdges(definition) as Edge[])
      setServerErrors([])
      setDirty(definitionSnapshot(definition) !== savedDefinition.current)
      return true
    } catch {
      return false
    }
  }, [yamlText])

  // Switch view. Leaving the YAML editor for a canvas-bearing mode requires syntactically
  // valid YAML; otherwise the switch is blocked and the YAML view stays put with markers.
  const switchView = useCallback(
    (mode: ViewMode) => {
      const leavingYaml = viewMode === 'yaml' || viewMode === 'side-by-side'
      const enteringCanvas = mode === 'canvas' || mode === 'side-by-side'
      if (leavingYaml && enteringCanvas) {
        if (!flushYamlToCanvas()) return // invalid YAML — block the switch
      }
      setViewMode(mode)
    },
    [viewMode, flushYamlToCanvas]
  )

  // Client-side semantic validation (FLW-E001…FLW-E009) of what is on screen: the text in the YAML
  // and side-by-side views, the graph on the canvas. null: the text cannot be read, which blocks.
  const validation = useMemo(() => {
    try {
      const definition = viewMode === 'canvas' ? currentDefinition : parseYamlToFlow(yamlText)
      return validateFlowSemantics(definition, { taskTypeCatalog: taskTypeIds, nativeFlow: record?.nativeFlow === true })
    } catch {
      return null
    }
  }, [viewMode, yamlText, currentDefinition, taskTypeIds, record?.nativeFlow])
  const semanticErrors = useMemo(() => validation ?? [], [validation])

  const allProblems = useMemo(
    () => [...semanticErrors, ...serverErrors, ...interactionProblems],
    [semanticErrors, serverErrors, interactionProblems]
  )

  // Distribute node-scoped errors (client + server) onto data.validationErrors.
  const decoratedNodes = useMemo(() => {
    const byNode = groupErrorsByNode([...semanticErrors, ...serverErrors])
    return nodes.map((node) => ({
      ...node,
      ariaLabel: t('nodeNamed', { type: t(`nodeTypes.${node.type}`), name: node.data.label === node.data.dsl.type ? t(`nodeTypes.${node.data.dsl.type}`) : node.data.label }),
      domAttributes: { 'aria-description': [t('nodeDescription'), ...(byNode.get(node.id) ?? []).map((error) => describeFlowValidationError(error, i18n.language))].join('. ') },
      data: { ...node.data, label: node.data.label === node.data.dsl.type ? t(`nodeTypes.${node.data.dsl.type}`) : node.data.label, validationErrors: byNode.get(node.id) ?? [] }
    }))
  }, [nodes, semanticErrors, serverErrors, t, i18n.language])

  const onNodesChange = useCallback((changes: NodeChange<DesignerNode>[]) => {
    setNodes((current) => applyNodeChanges(changes, current))
    if (changes.some((change) => change.type !== 'select' && change.type !== 'dimensions')) {
      setServerErrors([])
      setDirty(true)
    }
  }, [])

  const onEdgesChange = useCallback((changes: EdgeChange<Edge>[]) => {
    setEdges((current) => applyEdgeChanges(changes, current))
    if (changes.some((change) => change.type !== 'select')) {
      setServerErrors([])
      setDirty(true)
    }
  }, [])

  const isValidConnection: IsValidConnection<Edge> = useCallback(
    (connection) => {
      const verdict = evaluateConnection(
        {
          source: connection.source ?? null,
          target: connection.target ?? null,
          sourceHandle: connection.sourceHandle,
          targetHandle: connection.targetHandle
        },
        nodes as unknown as FlowCanvasNode[],
        edges as unknown as FlowCanvasEdge[]
      )
      return verdict.ok
    },
    [nodes, edges, t]
  )

  const onConnect = useCallback(
    (connection: Connection) => {
      const verdict = evaluateConnection(
        {
          source: connection.source,
          target: connection.target,
          sourceHandle: connection.sourceHandle,
          targetHandle: connection.targetHandle
        },
        nodes as unknown as FlowCanvasNode[],
        edges as unknown as FlowCanvasEdge[]
      )
      if (!verdict.ok) {
        // isValidConnection already blocks these during the gesture; keep a Problems
        // entry so the rejection is explained rather than silent.
        setInteractionProblems((current) => [
          ...current.slice(-4),
          { source: 'interaction', code: verdict.code ?? 'CONNECTION_REJECTED', nodeId: connection.source, message: t(`connection.${verdict.code ?? 'CONNECTION_REJECTED'}`, { source: connection.source, target: connection.target, sourceHandle: connection.sourceHandle ?? '', type: nodes.find((node) => node.id === connection.source)?.type ?? '' }) }
        ])
        return
      }
      const sourceNode = nodes.find((node) => node.id === connection.source)
      const { kind, armIndex } = connectionKind(sourceNode?.type, connection.sourceHandle)
      const edge: FlowCanvasEdge = {
        id: `${connection.source}__${connection.sourceHandle ?? kind}__${connection.target}`,
        source: connection.source,
        target: connection.target,
        sourceHandle: connection.sourceHandle,
        targetHandle: connection.targetHandle,
        data: { kind, armIndex }
      }
      setEdges((current) => [...current, edge as Edge])
      setInteractionProblems([])
      setServerErrors([])
      setDirty(true)
    },
    [nodes, edges, t]
  )

  const onConnectEnd: OnConnectEnd = useCallback((_event, state) => {
    if (state.isValid || !state.fromNode || !state.toNode || !state.fromHandle || !state.toHandle) return
    const forward = state.fromHandle.type === 'source'
    const connection = { source: forward ? state.fromNode.id : state.toNode.id, target: forward ? state.toNode.id : state.fromNode.id,
      sourceHandle: forward ? state.fromHandle.id : state.toHandle.id, targetHandle: forward ? state.toHandle.id : state.fromHandle.id }
    const verdict = evaluateConnection(connection, nodes as unknown as FlowCanvasNode[], edges as unknown as FlowCanvasEdge[])
    if (!verdict.ok) setInteractionProblems((current) => [...current.slice(-4), { source: 'interaction', code: verdict.code ?? 'CONNECTION_REJECTED', nodeId: connection.source,
      message: t(`connection.${verdict.code ?? 'CONNECTION_REJECTED'}`, { ...connection, type: nodes.find((node) => node.id === connection.source)?.type ?? '' }) }])
  }, [nodes, edges, t])

  const onDragOver = useCallback((event: React.DragEvent) => {
    if (event.dataTransfer.types.includes(FLOW_PALETTE_DRAG_MIME)) {
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
    }
  }, [])

  const insertTask = useCallback((descriptor: TaskTypeDescriptor, position: { x: number; y: number }, keyboard: boolean) => {
    const base = descriptor.id.replace(/[^a-zA-Z0-9_-]/g, '-')
    let counter = 1, id = `${base}-${counter}`
    const ids = new Set(nodes.map(node => node.id))
    while (ids.has(id)) { counter += 1; id = `${base}-${counter}` }
    const dsl: FlowNode = descriptor.id === 'map'
      ? { id, type: 'map', collection: '${input.items}', maxItems: 200, maxConcurrency: 10, failurePolicy: { mode: 'fail-fast' }, body: { id: `${id}-body`, type: 'task', taskType: 'http.request', input: {} } }
      : descriptor.id === 'sub-flow' ? { id, type: 'sub-flow', flowId: '' }
      : { id, type: 'task', taskType: descriptor.id, input: {} }
    if (keyboard) pendingFocus.current = id
    setNodes(current => [...current, { id, type: dsl.type, position, data: { dsl, label: nodeDisplayLabel(dsl), validationErrors: [] } }])
    if (viewMode !== 'canvas') setYamlText(text => {
      try {
        const definition = parseYamlToFlow(text)
        return serializeFlowToYaml({ ...definition, ...(dsl.type === 'map' ? { apiVersion: 'v1.1' } : {}), nodes: [...definition.nodes, dsl] })
      } catch { return text }
    })
    setServerErrors([])
    setDirty(true)
  }, [nodes, viewMode])
  const onInsert = useCallback((descriptor: TaskTypeDescriptor) => {
    const bounds = canvasRef.current?.getBoundingClientRect()
    insertTask(descriptor, screenToFlowPosition({ x: bounds ? bounds.left + bounds.width / 2 : 0, y: bounds ? bounds.top + bounds.height / 2 : 0 }), true)
  }, [insertTask, screenToFlowPosition])
  const onDrop = useCallback((event: React.DragEvent) => {
    const payload = event.dataTransfer.getData(FLOW_PALETTE_DRAG_MIME)
    if (!payload) return
    event.preventDefault()
    let descriptor: TaskTypeDescriptor
    try { descriptor = JSON.parse(payload) as TaskTypeDescriptor } catch { return }
    insertTask(descriptor, screenToFlowPosition({ x: event.clientX, y: event.clientY }), false)
  }, [insertTask, screenToFlowPosition])
  const focusNode = useCallback((nodeId: string) => {
    const element = Array.from(canvasRef.current?.querySelectorAll<HTMLElement>('.react-flow__node') ?? []).find((item) => item.dataset.id === nodeId)
    element?.focus()
  }, [])
  useEffect(() => {
    if (!pendingFocus.current) return
    const id = pendingFocus.current
    const frame = requestAnimationFrame(() => { focusNode(id); pendingFocus.current = null })
    return () => cancelAnimationFrame(frame)
  }, [nodes, focusNode])

  // Property-panel edits flow straight into the in-memory DSL model (no save).
  const onChangeDsl = useCallback((nodeId: string, nextDsl: FlowNode) => {
    // The canvas snapshot can lag behind YAML edits and keeps connections in edges.
    const previousDsl = currentDefinition.nodes.find(node => node.id === nodeId)
    const changedKeys = (Array.from(new Set([...Object.keys(previousDsl ?? {}), ...Object.keys(nextDsl)])) as (keyof FlowNode)[]).filter(key => key !== 'next' && JSON.stringify(previousDsl?.[key]) !== JSON.stringify(nextDsl[key]))
    if (changedKeys.includes('onError')) {
      setEdges(current => {
        const remaining = current.filter(edge => edge.source !== nodeId || edge.data?.kind !== 'onError')
        return nextDsl.onError ? [...remaining, { id: `${nodeId}__onError__${nextDsl.onError.next}`, source: nodeId, target: nextDsl.onError.next, sourceHandle: 'onError', data: { kind: 'onError' } }] : remaining
      })
    }
    setNodes((current) =>
      current.map((node) =>
        node.id === nodeId
          ? { ...node, data: { ...node.data, dsl: nextDsl, label: nodeDisplayLabel(nextDsl) } }
          : node
      )
    )
    if (viewMode === 'side-by-side') setYamlText(text => {
      try {
        const definition = parseYamlToFlow(text)
        return serializeFlowToYaml({ ...definition, nodes: definition.nodes.map(node => {
          if (node.id !== nodeId) return node
          const updated = { ...node }
          for (const key of changedKeys) {
            if (Object.prototype.hasOwnProperty.call(nextDsl, key)) Object.assign(updated, { [key]: nextDsl[key] })
            else delete updated[key]
          }
          return updated
        }) })
      } catch { return text }
    })
    setServerErrors([])
    setDirty(true)
  }, [viewMode, currentDefinition])

  const selectNode = useCallback((nodeId: string) => {
    setNodes((current) => current.map((node) => ({ ...node, selected: node.id === nodeId })))
    setInspectorOpen(true)
    requestAnimationFrame(() => focusNode(nodeId))
  }, [focusNode])

  const selectedNode = useMemo(
    () => {
      const selected = nodes.find(node => node.selected) as unknown as FlowCanvasNode | undefined
      if (!selected) return null
      const dsl = currentDefinition.nodes.find(node => node.id === selected.id)
      return dsl ? { ...selected, data: { ...selected.data, dsl } } : selected
    },
    [nodes, currentDefinition]
  )

  const applyServerRejection = useCallback((error: unknown): string => {
    if (isFlowApiError(error) && [400, 422].includes(error.status)) {
      if (error.body.errors.length) setConsoleOpen(true)
      setServerErrors(
        error.body.errors.map((entry) => ({
          source: 'server',
          path: entry.path,
          code: entry.code,
          nodeId: entry.nodeId ?? null,
          message: entry.message,
          ...(entry.params ? { params: entry.params } : {})
        }))
      )
      // The flow-level banner text, however, is NOT guaranteed to be validation-owned copy —
      // `toFlowApiError` (flowsApi.ts) wraps ANY publish/validate rejection this way, including a
      // 404/500 unrelated to validation. Map it through the shared, localized helper: a real 422
      // (no recognized status mapping) falls back to the validation-aware copy below; a genuine
      // transport failure (404/500/...) gets its proper localized status text instead of the raw
      // backend message.
      return errorMessage(error, error.body.errors.length > 0 ? 'validationFailed' : 'requestFailed')
    }
    setServerErrors([])
    return errorMessage(error, 'requestFailed')
  }, [errorMessage])

  // When the YAML editor is the active surface the YAML buffer is the source of truth; resolve
  // the definition to persist from it (falling back to the canvas projection on the canvas view).
  const resolveDefinitionToSave = useCallback((): FlowDefinition | null => {
    if (viewMode === 'yaml' || viewMode === 'side-by-side') {
      try {
        return parseYamlToFlow(yamlText)
      } catch {
        return null // invalid YAML — caller must NOT persist
      }
    }
    return currentDefinition
  }, [viewMode, yamlText, currentDefinition])

  const settingsDefinition = useMemo(() => resolveDefinitionToSave(), [resolveDefinitionToSave])
  const activeStartDrafts = currentStartDrafts(startDrafts, settingsDefinition)
  const invalidStarts = invalidStartDrafts(activeStartDrafts)
  useEffect(() => {
    if (activeStartDrafts !== startDrafts) setStartDrafts(activeStartDrafts)
  }, [activeStartDrafts, startDrafts])

  const saveDraft = useCallback(async (): Promise<boolean> => {
    // Graceful-degradation guard: never PATCH /flows/:id while the YAML editor holds an
    // invalid document. The stored draft keeps its last-valid value.
    if (invalidStarts) return false
    const definitionToSave = resolveDefinitionToSave()
    if (definitionToSave === null) {
      setLoadError(t('invalidYaml')); notify(t('invalidYaml'), true)
      return false
    }
    setSaving(true)
    setLoadError(null)
    try {
      const saved = await updateFlowDraft(workspaceId, flowId, { definition: definitionToSave, definitionYaml: serializeFlowToYaml(definitionToSave, yamlText) })
      savedDefinition.current = definitionSnapshot(normalizeDefinition(saved.definition, saved.name || saved.flowId))
      setRecord(saved)
      setServerErrors([])
      setDirty(false)
      setSavedAt(new Date().toISOString())
      notify(t('saved'))
      return true
    } catch (error) {
      const message = applyServerRejection(error)
      setLoadError(message); notify(message, true)
      return false
    } finally {
      setSaving(false)
    }
  }, [workspaceId, flowId, resolveDefinitionToSave, applyServerRejection, notify, t, yamlText, invalidStarts])

  const revert = useCallback(async () => {
    const loaded = await load()
    if (loaded) notify(t('reverted'))
    setSavedAt(null)
  }, [load, notify, t])

  const publish = useCallback(async () => {
    if (operation.current) return
    operation.current = true
    setPublishing(true)
    setLoadError(null)
    try {
      // Publish pins a version of the PERSISTED draft, so save the canvas first.
      const saved = await saveDraft()
      if (!saved) return
      const result = await publishFlow(workspaceId, flowId)
      setPublishedVersion(result.version)
      setPublishedHooks(result.triggers?.publicWebhooks ?? result.triggers?.webhooks?.filter(value => Boolean(value.address && value.secret)) ?? [])
      setStartsRefresh(value => value + 1)
      setRecord((current) => (current ? { ...current, hasUnpublishedChanges: false, publishedVersion: result.version } : current))
      notify(t('published', { version: result.version }))
      setServerErrors([])
    } catch (error) {
      const message = applyServerRejection(error)
      setLoadError(message); notify(message, true)
    } finally {
      setPublishing(false); operation.current = false
    }
  }, [workspaceId, flowId, saveDraft, applyServerRejection, notify, t])

  const blockingErrors = semanticErrors.length + serverErrors.length + (validation === null ? 1 : 0)

  const ariaLabelConfig: Partial<AriaLabelConfig> = {
    'node.a11yDescription.default': t('nodeDescription'),
    'node.a11yDescription.keyboardDisabled': t('nodeDescription'),
    'node.a11yDescription.ariaLiveMessage': ({ direction, x, y }) => t('nodeMoved', { direction: t(`directions.${direction}`), x, y }),
    'edge.a11yDescription.default': t('edgeDescription'),
    'controls.ariaLabel': t('controls.ariaLabel'),
    'handle.ariaLabel': t('handle.ariaLabel'),
    'minimap.ariaLabel': t('minimap.ariaLabel'),
    'controls.zoomIn.ariaLabel': t('zoomIn'), 'controls.zoomOut.ariaLabel': t('zoomOut'),
    'controls.fitView.ariaLabel': t('fitView'), 'controls.interactive.ariaLabel': t('toggleInteractive'),
  }
  const ARROW_DIRECTIONS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as const
  function canvasKey(event: React.KeyboardEvent) {
    const element = (event.target as HTMLElement).closest<HTMLElement>('.react-flow__node')
    if (!element?.dataset.id) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault(); event.stopPropagation()
      selectNode(element.dataset.id); setInspectorOpen(true)
      requestAnimationFrame(() => document.getElementById('flow-inspector-heading')?.focus())
    } else if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation()
      setNodes((current) => current.map((node) => ({ ...node, selected: false })))
      element.focus()
    } else if (Object.prototype.hasOwnProperty.call(ARROW_DIRECTIONS, event.key)) {
      // Match React Flow 12.11.0 keyboard movement after Escape deselects a node.
      // Selected nodes keep React Flow's own handler.
      const id = element.dataset.id
      const state = flowStore.getState()
      const node = nodes.find((candidate) => candidate.id === id)
      if (!node || node.selected || !(node.draggable ?? state.nodesDraggable)) return
      event.preventDefault(); event.stopPropagation()
      const [dx, dy] = ARROW_DIRECTIONS[event.key as keyof typeof ARROW_DIRECTIONS]
      const factor = event.shiftKey ? 4 : 1
      const [vx, vy] = state.snapToGrid ? state.snapGrid : [5, 5]
      const position = { x: node.position.x + dx * vx * factor, y: node.position.y + dy * vy * factor }
      if (state.snapToGrid) { position.x = Math.round(position.x / vx) * vx; position.y = Math.round(position.y / vy) * vy }
      flowStore.setState({ ariaLiveMessage: state.ariaLabelConfig['node.a11yDescription.ariaLiveMessage']({ direction: event.key.replace('Arrow', '').toLowerCase(), x: Math.trunc(node.position.x), y: Math.trunc(node.position.y) }) })
      setNodes((current) => current.map((candidate) => candidate.id === id ? { ...candidate, selected: true, position } : { ...candidate, selected: false }))
      setServerErrors([])
      setDirty(true)
    }
  }
  const renderCanvasSurface = <section ref={canvasRef} className="designer-canvas relative min-w-0 flex-1" aria-label={t('canvas')} onDragOver={onDragOver} onDrop={onDrop} onKeyDownCapture={canvasKey}>
    <ReactFlow colorMode={theme === 'light' ? 'light' : 'dark'} nodes={decoratedNodes} edges={edges.map((edge) => ({ ...edge, ariaLabel: t(edge.data?.kind === 'onError' ? 'errorEdgeNamed' : 'edgeNamed', { source: edge.source, target: edge.target }), style: edge.data?.kind === 'onError' ? { strokeDasharray: '6 4' } : edge.style, label: edge.data?.kind === 'onError' ? t('ifStepFails') : edge.data?.kind === 'default' ? t('defaultConnection') : edge.label }))} nodeTypes={flowNodeTypes}
      onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect} onConnectEnd={onConnectEnd} isValidConnection={isValidConnection}
      onDelete={({ nodes: deletedNodes, edges: deletedEdges }) => {
        const deletedIds = new Set(deletedNodes.map(node => node.id))
        const remainingEdges = edges.filter(edge => !deletedIds.has(edge.source) && !deletedIds.has(edge.target) && !deletedEdges.some(deleted => deleted.id === edge.id))
        setNodes(current => {
          const remainingNodes = current.filter(node => !deletedIds.has(node.id))
          const rebuilt = nodesToDefinition(baseDefinition, remainingNodes as FlowCanvasNode[], remainingEdges as FlowCanvasEdge[])
          return remainingNodes.map((node, index) => ({ ...node, data: { ...node.data, dsl: rebuilt.nodes[index] } }))
        })
        if (viewMode !== 'side-by-side') return
        setYamlText(text => {
          try {
            const definition = parseYamlToFlow(text)
            const remainingNodes = definitionToNodes(definition).filter(node => !deletedNodes.some(deleted => deleted.id === node.id))
            const remainingEdges = definitionToEdges(definition).filter(edge => !deletedIds.has(edge.source) && !deletedIds.has(edge.target) && !deletedEdges.some(deleted => deleted.id === edge.id))
            return serializeFlowToYaml(nodesToDefinition(definition, remainingNodes, remainingEdges), text)
          } catch { return text }
        })
      }}
      onNodeClick={(_event, node) => { selectNode(node.id); setInspectorOpen(true) }} ariaLabelConfig={ariaLabelConfig}
      deleteKeyCode={['Backspace', 'Delete']} fitView={true} proOptions={{ hideAttribution: true }}>
      <Background gap={16} /><Controls />
    </ReactFlow>
    {nodes.length === 0 && <div className="pointer-events-none absolute inset-x-0 top-8"><EmptyState icon={undefined} title={t('emptyCanvas')} description={t('emptyCanvasDescription')} primaryAction={null} secondaryAction={null} titleAs="h2" bordered={false} className="min-w-0" /></div>}
  </section>
  const renderYamlSurface = <div className="designer-yaml flex min-w-0 flex-1 flex-col" data-testid="designer-yaml-pane">
    {!yamlValidity.parseable && <div data-testid="designer-yaml-degraded-banner"><Callout warning={true} message={t('degraded')} /></div>}
    <FlowYamlEditor value={yamlText} onChange={(text) => {
      // Monaco echoes external value replacements, including a reverted draft.
      if (text === yamlText) return
      setYamlText(text)
      setDirty(true)
      // A refusal of the earlier text does not describe this one.
      setServerErrors([])
      setInteractionProblems([])
    }} nativeFlow={record?.nativeFlow === true} taskTypeCatalog={taskTypeIds} onValidityChange={setYamlValidity} readOnly={false} />
  </div>
  if (loadFailure && record === null) return <section><h1 className="text-lg font-semibold">{t('title')}</h1><LoadFailure error={loadFailure} retry={() => void load()} /></section>
  if (loading && record === null) return <Loading />
  const status = record?.status?.trim() || 'draft'
  const statusLabel = ['draft', 'published', 'archived', 'failed'].includes(status) ? t(`status.${status}`) : status
  return <CanvasLayout embedded={true} fullScreen={false} mainId="flow-designer-canvas" mainLabel={t('view')} skipLinkLabel={t('canvas')} className="console-flow-designer min-w-0" data-testid="console-flow-designer-page"
    toolbar={null} smallScreenNotice={<></>}
    paletteOpen={paletteOpen} defaultPaletteOpen={true} onPaletteOpenChange={setPaletteOpen} paletteLabel={t('palette')}
    palette={<FlowPalette workspaceId={workspaceId} onCatalogLoaded={setTaskTypes} onInsert={onInsert} />}
    inspectorOpen={inspectorOpen} defaultInspectorOpen={true} onInspectorOpenChange={setInspectorOpen} inspectorLabel={t('inspector')}
    inspector={selectedNode && viewMode !== 'yaml' ? <div onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); const id = selectedNode.id; setNodes((current) => current.map((node) => ({ ...node, selected: false }))); requestAnimationFrame(() => focusNode(id)) } }}><NodePropertyPanel workspaceId={workspaceId} key={selectedNode.id} node={selectedNode} taskTypes={taskTypes} stepIds={nodes.map((node) => node.id)} errorStepIds={currentDefinition.nodes.filter(node => node.onError && node.id !== selectedNode.id).map(node => node.id)} suggestions={approvalValueExpressions(currentDefinition.nodes, selectedNode.id)} onChangeDsl={onChangeDsl} /><div className="p-3"><Button variant="secondary" onClick={() => void deleteElements({ nodes: [{ id: selectedNode.id }] })}>{t('deleteStep')}</Button></div></div> : settingsDefinition ? <><FlowSettings workspaceId={workspaceId} definition={settingsDefinition} taskTypes={taskTypes} onChange={(definition) => { if (viewMode !== 'canvas') setYamlText(previous => serializeFlowToYaml(definition, previous)); else setRecord(current => current ? { ...current, definition } : current); setServerErrors([]); setDirty(true) }} /><div className="p-3"><TriggerPanel drafts={startDrafts} onDraftsChange={setStartDrafts} workspaceId={workspaceId} flowId={flowId} definition={settingsDefinition} nativeFlow={record?.nativeFlow ?? false} yaml={yamlText} errors={serverErrors} onChange={definition => { if (viewMode !== 'canvas') setYamlText(previous => serializeFlowToYaml(definition, previous)); else setRecord(current => current ? { ...current, definition } : current); setServerErrors([]); setDirty(true) }} /></div></> : <Text variant="body" tone="muted">{t('inspectorEmpty')}</Text>}
    console={allProblems.length ? <FlowProblemsPanel problems={allProblems} onSelectNode={selectNode} /> : null} consoleLabel={t('problems', { count: allProblems.length })} consoleActions={null}
    consoleOpen={consoleOpen} defaultConsoleOpen={true} onConsoleOpenChange={setConsoleOpen}
    header={<div className="min-w-0 w-full space-y-3">
      <PageHeader as="div" wrapTitle={true} title={record?.name ?? flowId} description="" breadcrumbs={[{ label: t('flows'), href: '/console/flows' }]} status="" statuses={{}} meta={[]} tabs={null} actions={[]} labels={{ title: record?.name ?? flowId, description: '', moreActions: t('actions'), sections: t('actions') }} />
      <div className="flex min-w-0 flex-wrap items-center gap-2"><StatusTag status={status} label={statusLabel} statuses={{ [status]: { label: statusLabel, tone: status === 'published' ? 'success' : status === 'draft' ? 'warning' : status === 'failed' ? 'destructive' : 'neutral' } }} uppercase={false} />
        {publishedVersion !== null && <Badge variant="soft" tone="success" data-testid="published-version-badge">{t('published', { version: publishedVersion })}</Badge>}
        {dirty ? <Text variant="supporting" tone="warning" data-testid="unsaved-changes-indicator">{t('unsaved')}</Text> : savedAt ? <Text variant="supporting" tone="success" data-testid="saved-indicator">{t('saved')}</Text> : null}
      </div>
      <Tabs value={viewMode} defaultValue="canvas" variant="pills" onValueChange={(value) => switchView(value as ViewMode)} className="min-w-0">
        <TabsList indicator={true} fullWidth={false} aria-label={t('view')} data-testid="flow-view-switcher">{(['canvas', 'yaml', 'side-by-side'] as const).map((mode) => <TabsTab key={mode} value={mode} icon={undefined} count={undefined} className={focus} data-testid={`view-mode-${mode}`}>{t(mode)}</TabsTab>)}</TabsList>
      </Tabs>
      <div role="group" aria-label={t('actions')} className="flex min-w-0 flex-wrap items-center gap-2">
        <FlowRunTriggerButton workspaceId={workspaceId} flowId={flowId} flowName={record?.name ?? flowId} publishedVersion={publishedVersion} />
        <Link href={`/console/flows/${encodeURIComponent(flowId)}/runs`} tone="primary" underline="always" external={false} externalLabel="" aria-label={t('historyNamed', { name: record?.name ?? flowId })} className={focus}>{t('history')}</Link>
        {invalidStarts && <p id="invalid-starts-reason" role="alert">{t('starts.invalidMatches')}</p>}
        <Button variant="ghost" disabled={viewMode !== 'canvas' || saving || publishing || history.current.index <= 0} onClick={() => restoreHistory(-1)}>{t('undo')}</Button>
        <Button variant="ghost" disabled={viewMode !== 'canvas' || saving || publishing || history.current.index >= history.current.entries.length - 1} onClick={() => restoreHistory(1)}>{t('redo')}</Button>
        <Button variant="ghost" disabled={saving || publishing} onClick={() => void revert()}>{t('revert')}</Button>
        <Button aria-describedby={invalidStarts ? "invalid-starts-reason" : undefined} variant="secondary" disabled={saving || publishing || invalidStarts} onClick={() => void saveDraft()} data-testid="save-draft-button">{t(saving ? 'saving' : 'save')}</Button>
        <Button aria-describedby={invalidStarts ? "invalid-starts-reason" : undefined} variant="primary" disabled={saving || publishing || invalidStarts || blockingErrors > 0} title={blockingErrors > 0 ? t('publishBlocked') : undefined} onClick={() => void publish()} data-testid="publish-button">{t(publishing ? 'publishing' : 'publish')}</Button>
        <DeleteFlowAction workspaceId={workspaceId} flowId={flowId} flowName={record?.name ?? flowId} disabled={saving || publishing} />
      </div>
      {publishedVersion !== null && (dirty || record?.hasUnpublishedChanges) && <p>{t('starts.published')}</p>}
      <AlertDialog open={publishedHooks.length > 0} onOpenChange={open => { if (!open) setPublishedHooks([]) }}><AlertDialogContent size="sm"><AlertDialogHeader><AlertDialogTitle>{t('starts.webhook')}</AlertDialogTitle><AlertDialogDescription>{t('starts.secretOnce')}</AlertDialogDescription></AlertDialogHeader><div className="max-h-[50vh] overflow-y-auto space-y-3">{publishedHooks.map(hook => <div key={hook.triggerId} className="space-y-2"><p className="break-all">{new URL(hook.address, window.location.origin).href}</p><code className="block break-all">{hook.secret}</code></div>)}</div><AlertDialogFooter><Button onClick={() => setPublishedHooks([])}>{t('starts.dismiss')}</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>
      {publishedVersion !== null && <div tabIndex={0} className="max-h-32 overflow-y-auto rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
        <PublishedStarts workspaceId={workspaceId} flowId={flowId} publishedVersion={publishedVersion} title={t('starts.publishedTitle')} refreshKey={startsRefresh} />
      </div>}
      {loadError && <div data-testid="designer-error-banner"><Callout message={loadError} /></div>}
    </div>}>
    <div className={`designer-views flex h-full min-w-0 ${viewMode === 'side-by-side' ? 'flex-col xl:flex-row' : ''}`}>
      {(viewMode === 'canvas' || viewMode === 'side-by-side') && renderCanvasSurface}
      {(viewMode === 'yaml' || viewMode === 'side-by-side') && renderYamlSurface}
    </div>
  </CanvasLayout>
}
