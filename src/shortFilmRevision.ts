import type { AssetVersionReference, ScriptTextGeneration } from '../shared/domain'

export type FilmRevisionTarget =
  | { kind: 'brief'; label: string }
  | { kind: 'script'; label: string; versionId: string }
  | ({ kind: 'asset'; label: string } & AssetVersionReference)
  | { kind: 'shot'; label: string; shotId: string }

export type FilmRevision =
  | { kind: 'script'; versionId: string; text: string; generation: ScriptTextGeneration }
  | ({ kind: 'asset'; description: string } & AssetVersionReference)
  | { kind: 'shot'; shotId: string; description: string; composition: string; dialogue: string[]; generation: ScriptTextGeneration }
