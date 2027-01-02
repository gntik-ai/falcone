import { Handle, Position, type NodeProps } from '@xyflow/react'
import { Repeat } from 'lucide-react'
import { NodeShell } from './NodeShell'
import { useCopy } from '../copy'
import type { FlowCanvasNodeData } from '../flowGraphModel'

export function MapNode({ data, selected }: NodeProps) {
  const { t } = useCopy()
  const node = data as FlowCanvasNodeData
  return <><Handle type="target" position={Position.Top} /><NodeShell typeLabel={t('nodeTypes.map')} label={node.label} icon={Repeat} selected={selected} validationErrors={node.validationErrors} badges={[]} /><Handle type="source" position={Position.Bottom} id="next" />
      <Handle type="source" position={Position.Right} id="onError" role="img" aria-label={t('ifStepFails')} title={t('ifStepFails')} style={{ borderRadius: 0 }} /></>
}
