// Flow DSL TypeScript model for the console designer (change: add-console-flow-designer).
//
// Mirrors packages/internal-contracts/src/flow-definition.json (apiVersion v1.0). This is the
// console-side view of the shared contract; the AUTHORITATIVE structural + semantic rules stay
// in the contract package (flow-definition.json + flow-definition-validator.mjs), which the
// designer imports directly for client-side validation. Kept intentionally thin: only the fields
// the canvas/property-panels read or write.

export type FlowNodeType =
  | 'sequence'
  | 'parallel'
  | 'task'
  | 'branch'
  | 'wait'
  | 'approval'
  | 'sub-flow'
  | 'map'

export interface RetryPolicy {
  maxAttempts?: number
  backoffCoefficient?: number
  initialInterval?: string
  maximumInterval?: string
  nonRetryableErrors?: string[]
}

export interface BranchArm {
  when: string
  next: string
}

export interface FlowNodeBase {
  id: string
  type: FlowNodeType
  name?: string
  next?: string
  onError?: { next: string }
}

export interface SequenceNode extends FlowNodeBase {
  type: 'sequence'
  steps: string[]
}

export interface ParallelNode extends FlowNodeBase {
  type: 'parallel'
  branches: string[]
}

export interface TaskNode extends FlowNodeBase {
  type: 'task'
  taskType: string
  input?: Record<string, unknown>
  retryPolicy?: RetryPolicy
}

export interface BranchNode extends FlowNodeBase {
  type: 'branch'
  arms: BranchArm[]
  default?: string
}

export interface WaitNode extends FlowNodeBase {
  type: 'wait'
  duration: string
}

export interface ApprovalNode extends FlowNodeBase {
  type: 'approval'
  approvers?: string[]
  timeout?: string
  onTimeout?: 'fail' | 'reject'
  form?: import('../flowApprovalForm/values').ApprovalField[]
  reminders?: ApprovalReminders
}

export interface ApprovalReminders {
  to: string[]
  subject?: string
  text?: string
  onStart?: boolean
  after?: string
  every?: string
  max?: number
}

export interface SubFlowNode extends FlowNodeBase {
  type: 'sub-flow'
  flowId: string
  flowVersion?: string
  compiledPlanHash?: string
  input?: Record<string, unknown>
}

export interface MapNode extends FlowNodeBase {
  type: 'map'
  collection: string
  maxItems: number
  maxConcurrency: number
  failurePolicy: { mode: 'continue' | 'fail-fast' }
  body: TaskNode | SubFlowNode
}

export type FlowNode =
  | SequenceNode
  | ParallelNode
  | TaskNode
  | BranchNode
  | WaitNode
  | ApprovalNode
  | SubFlowNode
  | MapNode

export interface CanvasNodePosition {
  x: number
  y: number
}

export interface CanvasMetadata {
  nodes?: Record<string, CanvasNodePosition>
  [key: string]: unknown
}

export interface FlowDefinition {
  apiVersion: 'v1.0' | 'v1.1'
  timeout?: string
  onFailure?: TaskNode
  name: string
  description?: string
  inputs?: Record<string, { type: string; required?: boolean; description?: string; default?: unknown }>
  triggers?: import('../flowStarts/model').FlowTrigger[]
  nodes: FlowNode[]
  canvasMetadata?: CanvasMetadata
}

// A node-scoped semantic error (matches the shared validator's shape
// { code, nodeId, message, params? } and the server 422 error entries).
export interface ValidationError {
  path?: string
  source?: 'server' | 'interaction'
  code: string
  nodeId: string | null
  message: string
  params?: Record<string, unknown>
}

// Per-DSL-construct descriptor returned by the task-type catalog endpoint
// (GET /v1/flows/workspaces/{workspaceId}/task-types).
export interface TaskTypeDescriptor {
  id: string
  label: string
  category: string
  inputSchema: JsonSchemaObject
}

export interface JsonSchemaObject {
  $id?: string
  type?: string
  required?: string[]
  properties?: Record<string, JsonSchemaProperty>
  additionalProperties?: boolean
  [key: string]: unknown
}

export interface JsonSchemaProperty {
  type?: string
  enum?: unknown[]
  description?: string
  format?: string
  items?: JsonSchemaProperty
  minimum?: number
  maximum?: number
  'x-falcone-expression'?: boolean
  [key: string]: unknown
}
