import type { AssetType } from './domain.ts'

export interface AssetImageBatchItem {
  assetId: string
  name: string
  type: AssetType
  versionId: string
  state: 'approved' | 'reuse' | 'generate' | 'adopt' | 'waiting' | 'queued' | 'running' | 'uncertain' | 'failed' | 'blocked'
  estimatedUnits: number
  detail?: string
  jobId?: string
}

export interface AssetImageBatchView {
  versionId: string
  planHash: string
  estimatedUnits: number
  availableUnits: string
  modelName?: string
  items: AssetImageBatchItem[]
  canSubmit: boolean
}

export interface AssetImageBatchInput {
  versionId: string
  planHash: string
  expectedUnits: number
  requestId: string
}
