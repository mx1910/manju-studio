import type { CreativeIntent } from './creative-intent.ts'

export type ScriptMode = 'import' | 'outline' | 'idea'
export type ScriptKind = 'parsed' | 'template' | 'generated' | 'edited'
export type AssetType = 'character' | 'look' | 'location' | 'prop' | 'style'

export interface User {
  id: string
  email: string
  displayName: string
}

export interface ProjectSummary {
  id: string
  title: string
  revision: number
  createdAt: string
  updatedAt: string
  archivedAt?: string
  mode?: 'short-film' | 'series' | ProjectStarterMode
}

export type ProjectStarterMode = 'agent' | 'image' | 'video'
export const mediaStarterPromptLimit = 4000
export const seriesEpisodeCount = { min: 2, max: 20, default: 5 } as const

export interface DramaSeriesOutline {
  genre: string
  audience: string
  synopsis: string
  world: string
  characters: string
}

export interface DramaSeriesEpisode {
  ordinal: number
  title: string
  synopsis: string
  sourceText: string
  projectId?: string
  archivedAt?: string
}

export interface SeriesCreateInput {
  requestId: string
  title: string
  sourceMode: 'idea' | 'import'
  sourceText: string
  episodeCount: number
  durationSeconds: number
  aspect: Shot['aspect']
  visualStyle: string
}

export interface DramaSeriesSummary extends Pick<SeriesCreateInput,
  'title' | 'episodeCount' | 'durationSeconds' | 'aspect' | 'visualStyle'> {
  id: string
  revision: number
  updatedAt: string
  archivedAt?: string
  confirmedAt?: string
}

export interface DramaSeries extends DramaSeriesSummary, Pick<SeriesCreateInput, 'sourceMode' | 'sourceText'> {
  outline: DramaSeriesOutline
  episodes: DramaSeriesEpisode[]
}

export interface DramaSeriesDraftInput {
  revision: number
  title: string
  outline: DramaSeriesOutline
  episodes: Omit<DramaSeriesEpisode, 'projectId' | 'archivedAt'>[]
  confirm?: boolean
}

export interface ShortFilmSeed {
  sourceMode: 'idea' | 'import'
  sourceText: string
}

export const shortFilmCheckpointStages = ['asset-design', 'asset-images', 'storyboard', 'keyframes', 'videos'] as const
export type ShortFilmCheckpointStage = typeof shortFilmCheckpointStages[number]

export interface ShortFilmBrief extends ShortFilmSeed {
  creativeIntent?: CreativeIntent
  assetIntent?: { scriptVersionId: string; intent: CreativeIntent }
  synopsis: string
  durationSeconds: number
  aspect: Shot['aspect']
  visualStyle: string
  shotMode?: 'auto' | 'scene'
  referenceMediaId?: string
  confirmedAt?: string
  confirmedStages?: ShortFilmCheckpointStage[]
  additionalAssetIds?: string[]
  proposal?: ScriptTextGeneration
}

export interface ShortFilmBriefInput extends Pick<ShortFilmBrief, 'synopsis' | 'durationSeconds' | 'aspect' | 'visualStyle' | 'shotMode'> {
  revision: number
  title: string
  confirm?: boolean
}

export interface SourceScript {
  id: string
  mode: ScriptMode
  text: string
  filename?: string
  file?: { id: string; size: number; sha256: string }
  createdAt: string
}

export interface ScriptSegment {
  kind: 'action' | 'dialogue' | 'narration'
  start: number
  end: number
  text: string
  speaker?: string
}

export interface ScriptScene {
  id: string
  title: string
  location: string
  text: string
  characters: string[]
  start: number
  end: number
  segments?: ScriptSegment[]
}

export interface ScriptSuggestion {
  id: string
  type: 'action' | 'dialogue' | 'format'
  start: number
  end: number
  excerpt: string
  replacement: string
  reason: string
  impact: string
  status: 'pending' | 'accepted' | 'rejected'
  draftVersionId?: string
}

export interface ScriptVersion {
  id: string
  sourceId: string
  baseVersionId?: string
  kind: ScriptKind
  text: string
  scenes: ScriptScene[]
  suggestions?: ScriptSuggestion[]
  generation?: ScriptTextGeneration
  createdAt: string
}

export interface ScriptTextGeneration {
  source: 'provider'
  model: string
  totalTokens?: number
}

export const assetReferenceViewKinds = ['front', 'side', 'three-quarter', 'back', 'overview', 'detail', 'other'] as const

export interface AssetReferenceView {
  mediaId: string
  view: typeof assetReferenceViewKinds[number]
}

export type AssetProfile =
  | { type: 'character'; appearance: string; physique: string; identifyingFeatures: string; referenceViews: AssetReferenceView[] }
  | { type: 'location'; layout: string; fixedObjects: string; lighting: string; referenceViews: AssetReferenceView[] }
  | { type: 'look'; clothing: string; makeup: string; hair: string; accessories: string; equipment: string; referenceViews: AssetReferenceView[] }
  | { type: 'prop'; shape: string; scale: string; state: string; holderCharacterId?: string; referenceViews: AssetReferenceView[] }
  | { type: 'style'; palette: string; linework: string; lighting: string; realism: string; conventions: string; referenceViews: AssetReferenceView[] }

export interface AssetRequirement {
  type: 'character' | 'location' | 'prop'
  name: string
  sceneIds: string[]
  existingAssetId?: string
}

export interface AssetVersion {
  id: string
  description: string
  createdAt: string
  approvedAt?: string
  approved?: true
  mediaIds?: string[]
  profile?: AssetProfile
}

export interface ProjectMedia {
  id: string
  filename: string
  mime: 'image/png' | 'image/jpeg' | 'image/webp'
  size: number
  createdAt: string
}

export interface Asset {
  id: string
  type: AssetType
  name: string
  archivedAt?: string
  characterId?: string
  versions: AssetVersion[]
  approvedVersionId: string | null
}

export interface AssetVersionReference {
  assetId: string
  versionId: string
}

export type ShotLocalChange = 'locked' | 'allowed'

export type ShotBindingConstraints =
  | {
      kind: 'character'
      position?: 'left' | 'center' | 'right'
      depth?: 'foreground' | 'midground' | 'background'
      facing?: 'camera' | 'left' | 'right' | 'away'
      size?: 'small' | 'medium' | 'large'
      action?: string
    }
  | {
      kind: 'prop'
      holderCharacterId?: string
      position?: 'left' | 'center' | 'right'
      state?: string
    }

export interface ShotAssetBinding extends AssetVersionReference {
  direction: string
  localChange?: ShotLocalChange
  constraints?: ShotBindingConstraints
}

export interface Shot {
  id: string
  scriptVersionId: string
  sceneId: string
  origin?: 'manual'
  archivedAt?: string
  sourceRange?: { start: number; end: number }
  title: string
  description: string
  composition: string
  seconds: number
  aspect: '9:16' | '16:9' | '1:1'
  bindings: ShotAssetBinding[]
}

export interface ShotVideoSource {
  candidateId: string
  mediaId: string
  sha256: string
  mime: ProjectMedia['mime']
  size: number
}

export interface ShotManifest {
  creativeIntent?: CreativeIntent
  shotDirection?: { sourceHash: string; openingFrame: string; action: string; closingFrame: string }
  id: string
  projectId: string
  schemaVersion?: 1
  episodeId?: string
  shotRevisionId?: string
  hash: string
  createdAt: string
  shot: Shot
  projectStyle?: AssetVersionReference
  source: { scriptVersionId: string; sceneId: string; title: string; text: string; start: number; end: number }
  assets: Array<{ id: string; type: AssetType; name: string; characterId?: string; version: AssetVersion; direction: string; localChange?: ShotLocalChange; constraints?: ShotBindingConstraints; media?: ProjectMedia[] }>
  stateSnapshot?: StorySnapshot
  referenceMedia?: Array<{ mediaId: string; sha256: string; mime: ProjectMedia['mime']; size: number }>
  generation?: {
    kind: 'image' | 'video'
    purpose?: 'standalone'
    parameters: { aspect: Shot['aspect']; durationSeconds: number; seed?: number }
    scope: { mode: 'full_shot'; shotId: string; lockedAssetIds: string[]; changeableAssetIds: string[] }
    sourceImage?: ShotVideoSource
  }
}

export interface ManifestCompileInput { kind?: 'image' | 'video'; seed?: number; useApprovedImage?: boolean }

export const maxGenerationUnits = 1_000_000_000
export type GenerationFailureCode = 'invalid_plan' | 'execution_failed' | 'recovery_limit'

export interface GenerationJob {
  id: string
  projectId: string
  episodeId: string
  shotId: string
  manifestId: string
  kind: 'image' | 'video'
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'uncertain' | 'cancelled'
  reservedUnits: number
  actualUnits: number | null
  createdAt: string
  canCancel: boolean
  canRecheck?: boolean
  failureCode?: GenerationFailureCode
  imageResult?: { mediaId: string; localPlaceholder?: true }
  videoResult?: { mediaId: string; localPlaceholder?: true }
}

export interface AssetImageJob {
  id: string
  projectId: string
  assetId: string
  baseVersionId: string
  state: GenerationJob['state']
  reservedUnits: number
  actualUnits: number | null
  createdAt: string
  canCancel: boolean
  failureCode?: GenerationFailureCode
  resultVersionId?: string
}

export interface AssetImageQuote {
  planHash: string
  versionId: string
  modelId: string
  modelName: string
  estimatedUnits: number
}

export interface AssetImageJobsView {
  quote: AssetImageQuote | null
  jobs: AssetImageJob[]
}

export interface CanvasProductionItem {
  shotId: string
  kind: GenerationJob['kind']
  state: GenerationJob['state']
  mediaId?: string
  official?: true
}

export interface FinalVideoPlan {
  hash: string
  aspect: Shot['aspect'] | null
  durationSeconds: number
  shots: { shotId: string; title: string; seconds: number; approved: boolean }[]
  blockingMessage?: string
  exportedAt?: string
}

export interface ShotCandidate {
  id: string
  jobId: string
  manifestId: string
  mediaId: string
  kind: GenerationJob['kind']
  createdAt: string
  localPlaceholder?: true
  sourceCandidateId?: string
  wasSelected?: true
}

export interface ShotCandidateSelection {
  id: string
  candidateId: string
  kind: GenerationJob['kind']
  selectedAt: string
  action: 'approve' | 'rollback'
  previousSelectionId?: string
}

export interface ImageEditRegion {
  x: number
  y: number
  width: number
  height: number
}

export interface ShotLocalImageEdit {
  sourceCandidateId: string
  assetId: string
  region: ImageEditRegion
  instruction: string
}

export interface ShotCandidatePage {
  shotId: string
  candidates: ShotCandidate[]
  nextBefore: number | null
  selection: ShotCandidateSelection | null
}

export interface ShotGenerationReference {
  mediaId: string
  filename: string
  sha256: string
  mime: ProjectMedia['mime']
  size: number
  uses: Array<{
    assetId: string
    assetVersionId: string
    assetName: string
    assetType: AssetType
    view?: AssetReferenceView['view']
  }>
}

export interface ShotImagePlan {
  manifestId: string
  manifestHash: string
  aspect: Shot['aspect']
  seed?: number
  referenceCount: number
  references: ShotGenerationReference[]
  availableUnits: string
  models: Array<{
    providerId: string
    providerName: string
    modelId: string
    modelName: string
    incompatibilities: string[]
    estimatedUnits: number | null
  }>
}

export interface ShotVideoPlan extends ShotImagePlan {
  durationSeconds: number
  sourceImage?: ShotVideoSource
}

export interface GenerationUsage {
  projectId: string
  account: { availableUnits: string; reservedUnits: string }
  image: { usedUnits: string; reservedUnits: string; taskCount: string }
  video: { usedUnits: string; reservedUnits: string; taskCount: string }
}

export type ShotReviewSeverity = 'warning' | 'error'
export type ShotReviewCategory = 'identity' | 'costume' | 'composition' | 'continuity' | 'prop' | 'other'

export interface ShotRuleFinding {
  code: string
  severity: ShotReviewSeverity
  message: string
  assetId?: string
}

export interface ShotReviewIssue {
  id: string
  category: ShotReviewCategory
  severity: ShotReviewSeverity
  description: string
  status: 'open' | 'resolved'
  revision: number
  candidateId?: string
  createdAt: string
  resolvedAt?: string
}

export interface ShotContinuityReview {
  shotId: string
  manifestId: string
  candidateId?: string
  rules: ShotRuleFinding[]
  issues: ShotReviewIssue[]
}

export interface ShotPreview {
  id: string
  shotId: string
  revision: number
  createdAt: string
  sha256: string
}

export type StoryEventChange =
  | { kind: 'costume'; change: { lookAssetId: string; lookVersionId: string } }
  | { kind: 'prop_holder'; change: { holderCharacterId: string | null } }
  | { kind: 'position'; change: { position: 'left' | 'center' | 'right'; detail?: string } }
  | { kind: 'environment'; change: { description: string } }
  | { kind: 'note'; change: { text: string } }

export interface StoryEventTarget {
  scriptVersionId: string
  sceneId: string
  subjectAssetId: string
}

export type StoryEvent = StoryEventTarget & StoryEventChange & { sequence: number }
export type StoryEventInput = StoryEventTarget & StoryEventChange & { requestId: string }

export interface WorldState {
  costumes: Record<string, { lookAssetId: string; lookVersionId: string }>
  propHolders: Record<string, string | null>
  positions: Record<string, { position: 'left' | 'center' | 'right'; detail?: string }>
  environments: Record<string, string>
  notes: { assetId: string; text: string; sequence: number }[]
}

export interface StorySnapshotInput { versionId: string; sceneId: string }

export interface StorySnapshot {
  id: string
  scriptVersionId: string
  sceneId: string
  throughSequence: number | null
  appliedSequences: number[]
  state: WorldState
  sha256: string
}

export type DirectorCanvasNode = { id: string; x: number; y: number } & (
  | { kind: 'shot'; shotId: string }
  | { kind: 'note'; text: string }
  | { kind: 'asset'; assetId: string; versionId: string }
)

export interface DirectorCanvasBoard {
  versionId: string
  revision: number
  viewport: { x: number; y: number; zoom: number }
  nodes: DirectorCanvasNode[]
  edges: { id: string; source: string; target: string }[]
}

export interface Project extends ProjectSummary {
  shortFilm?: ShortFilmBrief
  starterShotId?: string
  seriesEpisode?: { seriesId: string; ordinal: number }
  source: SourceScript | null
  versions: ScriptVersion[]
  approvedScriptId: string | null
  defaultStyle?: AssetVersionReference
  assets: Asset[]
  assetRequirements?: { scriptVersionId: string; items: AssetRequirement[] }
  media: ProjectMedia[]
  shots: Shot[]
  shotRevisionIds?: Record<string, string>
  manifests: ShotManifest[]
  shotPreviews: ShotPreview[]
  storyEvents?: StoryEvent[]
}

export const outlineDuration = { min: 15, max: 300, default: 60 } as const
export const shortFilmDuration = { min: 15, max: 180, default: 36 } as const
export const shortFilmSynopsisLimit = 4000
export const shortFilmStyleLimit = 160

export interface AddScriptInput { mode: ScriptMode; text: string; durationSeconds?: number; textModel?: 'deepseek' }

export type DesktopModelKind = 'text' | 'image' | 'video'

export interface DesktopModelSlot {
  baseUrl: string
  model: string
  keyConfigured: boolean
  active: boolean
}

export interface DesktopModelSettings extends Record<DesktopModelKind, DesktopModelSlot> {
  availableUnits: string
  restartRequired: boolean
}

export type DesktopModelSettingsPatch = Partial<Record<DesktopModelKind, {
  baseUrl?: string
  model?: string
  key?: string | null
}>>

export interface DesktopModelDiscovery {
  baseUrl: string
  models: { id: string; label: string }[]
  source: 'remote' | 'built-in'
}
export const scriptDraftInputLimit = 8000
export const scriptImportTextLimit = 80_000
export const scriptImportByteLimit = 2 * 1024 * 1024
export interface AssetVersionInput { description: string; mediaIds?: string[]; profile?: AssetProfile }
export interface AddAssetInput extends AssetVersionInput { type: AssetType; name: string; characterId?: string }
export interface AssetReferenceUpgradeInput {
  targetVersionId: string
  items: { shotId: string; fromVersionId: string }[]
}
export interface CreateShotInput { versionId: string; sceneId: string; title: string }
export interface ShotOrderInput { versionId: string; shotIds: string[]; previousShotIds: string[] }
export type UpdateShotInput = Pick<Shot, 'title' | 'description' | 'composition' | 'seconds' | 'aspect' | 'bindings'>
