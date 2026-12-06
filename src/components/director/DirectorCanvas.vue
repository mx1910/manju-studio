<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, shallowRef, useTemplateRef, watch } from 'vue'
import { Background } from '@vue-flow/background'
import { MarkerType, VueFlow, useVueFlow } from '@vue-flow/core'
import type { Connection, CoordinateExtent, Node, NodeChange, ViewportTransform } from '@vue-flow/core'
import { MiniMap } from '@vue-flow/minimap'
import { Crosshair, Layers3, LayoutGrid, Map as MapIcon, Minus, Plus, RefreshCw, Save, StickyNote, Trash2 } from '@lucide/vue'
import type { Asset, CanvasProductionItem, DirectorCanvasBoard, DirectorCanvasNode, Shot } from '../../../shared/domain.js'
import { ApiError, api } from '../../api'
import { arrangeCanvas } from '../../toonflow/arrangeCanvas'
import DirectorCanvasNavigator from './DirectorCanvasNavigator.vue'
import DirectorCanvasNodeCard from './DirectorCanvasNode.vue'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/core/dist/theme-default.css'
import '@vue-flow/minimap/dist/style.css'

const props = defineProps<{
  projectId: string
  versionId: string
  shots: Shot[]
  assets: Asset[]
  canCreateShots: boolean
  active: boolean
  busy: boolean
}>()
const emit = defineEmits<{ openShot: [shotId: string]; createShots: []; unsaved: [value: boolean] }>()

const flowId = `director-${props.projectId}-${props.versionId}`
const flow = useVueFlow({ id: flowId })
const frame = useTemplateRef<HTMLDivElement>('frame')
const abort = new AbortController()
const coordinateLimit = 1_000_000
const nodeLimit = 1500
const edgeLimit = 3000
const largeBoardThreshold = 32
const noteLimit = 1000
const minZoom = 0.1
const maxZoom = 4
const initialViewport = { x: 32, y: 32, zoom: 1 }
const nodeExtent: CoordinateExtent = [[-coordinateLimit, -coordinateLimit], [coordinateLimit, coordinateLimit]]
const edgeOptions = { markerEnd: MarkerType.ArrowClosed }

const ready = shallowRef(false)
const revision = shallowRef<number>()
const savedViewport = shallowRef<ViewportTransform>(initialViewport)
const loading = shallowRef(false)
const saving = shallowRef(false)
const arranging = shallowRef(false)
const dirty = shallowRef(false)
const conflict = shallowRef(false)
const error = shallowRef('')
const assetChoice = shallowRef('')
const miniMapPreference = shallowRef<boolean>()
const production = shallowRef(new Map<string, CanvasProductionItem[]>())
const productionLoading = shallowRef(false)
const productionError = shallowRef('')
let productionRequest: AbortController | undefined
let productionTimer: number | undefined
let fitOnFirstOpen = false
const viewEnabled = computed(() => props.active && ready.value && revision.value !== undefined
  && !loading.value && !saving.value && !arranging.value)
const editEnabled = computed(() => viewEnabled.value && !props.busy)
const canSave = computed(() => editEnabled.value && !conflict.value
  && (dirty.value || !sameViewport(flow.viewport.value, savedViewport.value)))
const zoom = computed(() => flow.viewport.value.zoom)
const zoomPercent = computed(() => Math.round(zoom.value * 100))
const endpoint = `/projects/${encodeURIComponent(props.projectId)}/canvas/${encodeURIComponent(props.versionId)}`
const shotsById = computed(() => new Map(props.shots.map(shot => [shot.id, shot])))
const shotNumbers = computed(() => new Map(props.shots.filter(shot => !shot.archivedAt).map((shot, index) => [shot.id, index + 1])))
const assetsById = computed(() => new Map(props.assets.map(asset => [asset.id, asset])))
const assetOptions = computed(() => props.assets.filter(asset => !asset.archivedAt)
  .flatMap(asset => asset.versions.flatMap((version, index) =>
    version.approved || version.approvedAt || asset.approvedVersionId === version.id
      ? [{ key: `${asset.id}/${version.id}`, assetId: asset.id, versionId: version.id, label: `${asset.name} · V${index + 1}` }]
      : [],
  )))
const selectedNodes = computed(() => flow.getSelectedNodes.value.filter(node => {
  const kind = canvasData(node)?.kind
  return kind === 'asset' || kind === 'note'
}))
const selectedEdges = computed(() => flow.getSelectedEdges.value)
const activeShotId = computed(() => {
  const selected = flow.getSelectedNodes.value
  const node = selected.length === 1 ? canvasData(selected[0]) : undefined
  return node?.kind === 'shot' ? node.shotId : undefined
})
const selectedNote = computed(() => {
  if (selectedNodes.value.length !== 1 || selectedEdges.value.length) return
  const note = canvasData(selectedNodes.value[0])
  if (note?.kind === 'note') return note
})
const nodeCount = computed(() => flow.getNodes.value.length)
const largeBoard = computed(() => nodeCount.value > largeBoardThreshold)
const showMiniMap = computed(() => miniMapPreference.value ?? !largeBoard.value)
const status = computed(() => {
  if (saving.value) return '正在保存画布…'
  if (arranging.value) return '正在整理节点…'
  if (loading.value) return '正在加载画布…'
  if (conflict.value) return '本地改动仍在画布上'
  if (dirty.value) return '有未保存改动'
  if (revision.value !== undefined) return '画布已同步'
  return ''
})

function canvasData(node: { data?: unknown }) {
  return node.data as DirectorCanvasNode | undefined
}

function flowNode(node: DirectorCanvasNode): Node<DirectorCanvasNode> {
  return {
    id: node.id, type: 'studio', position: { x: node.x, y: node.y },
    data: node, deletable: node.kind !== 'shot',
  }
}

function positionWithLimit(value: number) {
  return Math.max(-coordinateLimit, Math.min(coordinateLimit, value))
}

function viewportWithLimit(viewport: ViewportTransform): ViewportTransform {
  return { x: positionWithLimit(viewport.x), y: positionWithLimit(viewport.y), zoom: viewport.zoom }
}

function sameViewport(a: ViewportTransform, b: ViewportTransform) {
  return a.x === b.x && a.y === b.y && a.zoom === b.zoom
}

function nodeTitle(node: DirectorCanvasNode) {
  if (node.kind === 'note') return '便签'
  if (node.kind === 'shot') return shotsById.value.get(node.shotId)?.title ?? '镜头'
  const asset = assetsById.value.get(node.assetId)
  const versionIndex = asset?.versions.findIndex(version => version.id === node.versionId) ?? -1
  return asset ? `${asset.name}${versionIndex >= 0 ? ` · V${versionIndex + 1}` : ''}` : '固定资产版本'
}

function nodeDescription(node: DirectorCanvasNode) {
  if (node.kind === 'note') return node.text
  if (node.kind === 'asset') return assetsById.value.get(node.assetId)?.versions.find(version => version.id === node.versionId)?.description
  return shotsById.value.get(node.shotId)?.description
}

function isArchivedShot(node: DirectorCanvasNode) {
  return node.kind === 'shot' && Boolean(shotsById.value.get(node.shotId)?.archivedAt)
}

function stopProduction() {
  clearTimeout(productionTimer)
  productionRequest?.abort()
  productionRequest = undefined
  productionLoading.value = false
}

async function refreshProduction() {
  stopProduction()
  if (!props.active) return
  const request = new AbortController()
  productionRequest = request
  productionLoading.value = true
  productionError.value = ''
  try {
    const result = await api<{ versionId: string; items: CanvasProductionItem[] }>(`${endpoint}/production`, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
    })
    if (productionRequest !== request) return
    if (result.versionId !== props.versionId) throw new ApiError(409, '任务结果与当前剧本版本不一致。')
    const byShot = new Map<string, CanvasProductionItem[]>()
    for (const item of result.items) {
      if (!shotsById.value.has(item.shotId)) continue
      const items = byShot.get(item.shotId) ?? []
      items.push(item)
      byShot.set(item.shotId, items)
    }
    production.value = byShot
    if (result.items.some(item => item.state === 'queued' || item.state === 'running')) {
      productionTimer = window.setTimeout(refreshProduction, 3500)
    }
  } catch (cause) {
    if (productionRequest === request && !request.signal.aborted) {
      productionError.value = cause instanceof ApiError ? cause.message : '暂时无法读取生成结果。'
    }
  } finally {
    if (productionRequest === request) {
      productionRequest = undefined
      productionLoading.value = false
    }
  }
}

async function applyBoard(board: DirectorCanvasBoard, preserveView: boolean) {
  const nodeSelection = new Set(preserveView ? flow.getSelectedNodes.value.map(node => node.id) : [])
  const edgeSelection = new Set(preserveView ? flow.getSelectedEdges.value.map(edge => edge.id) : [])
  if (!preserveView) fitOnFirstOpen = board.revision === 0
  revision.value = board.revision
  savedViewport.value = board.viewport
  flow.setNodes(board.nodes.map(node => ({ ...flowNode(node), selected: nodeSelection.has(node.id) })))
  flow.setEdges(board.edges.map(edge => ({ ...edge, selected: edgeSelection.has(edge.id) })))
  if (ready.value && !preserveView) await flow.setViewport(board.viewport)
  dirty.value = false
  conflict.value = false
}

async function loadBoard(preserveView = false) {
  if (loading.value || saving.value || arranging.value) return
  loading.value = true
  error.value = ''
  try {
    await applyBoard(await api<DirectorCanvasBoard>(endpoint, { signal: abort.signal }), preserveView)
  } catch (cause) {
    if (!abort.signal.aborted) error.value = cause instanceof ApiError ? cause.message : '暂时无法加载画布，请重试。'
  } finally {
    loading.value = false
  }
}

async function saveBoard() {
  if (!canSave.value || revision.value === undefined) return
  const nodes: DirectorCanvasNode[] = []
  for (const node of flow.getNodes.value) {
    const data = canvasData(node)
    if (!data) {
      error.value = '画布节点缺少数据。请重新打开画布。'
      return
    }
    if (data.kind === 'note' && (!data.text.trim() || /[\0\uD800-\uDFFF]/u.test(data.text))) {
      error.value = '请填写有效的便签内容，或移除空便签后保存。'
      return
    }
    nodes.push({ ...data, x: positionWithLimit(node.position.x), y: positionWithLimit(node.position.y) })
  }
  const body = {
    revision: revision.value, viewport: viewportWithLimit(flow.getViewport()), nodes,
    edges: flow.getEdges.value.map(({ id, source, target }) => ({ id, source, target })),
  }
  saving.value = true
  error.value = ''
  try {
    const board = await api<DirectorCanvasBoard>(endpoint, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: abort.signal,
    })
    await applyBoard(board, true)
  } catch (cause) {
    if (abort.signal.aborted) return
    conflict.value = cause instanceof ApiError && cause.status === 409
    error.value = conflict.value ? '画布已有更新。载入最新版本后才能保存。'
      : cause instanceof ApiError ? cause.message : '暂时无法保存画布，请重试。'
  } finally {
    saving.value = false
  }
}

async function initialize() {
  ready.value = true
  await flow.setViewport(savedViewport.value)
  await fitInitialView()
}

function boundViewport(viewport: ViewportTransform) {
  if (!viewEnabled.value) return
  const bounded = viewportWithLimit(viewport)
  if (!sameViewport(viewport, bounded)) void flow.setViewport(bounded)
}

async function fitInitialView() {
  if (!fitOnFirstOpen || !ready.value || !props.active) return
  fitOnFirstOpen = false
  if (!await flow.fitView({ padding: 0.18, maxZoom: 1 })) fitOnFirstOpen = true
}

function clearSelection() {
  flow.removeSelectedNodes(flow.getSelectedNodes.value)
  flow.removeSelectedEdges(flow.getSelectedEdges.value)
}

function selectShot(shotId: string) {
  const node = flow.findNode(shotId)
  if (!viewEnabled.value || !node) return false
  clearSelection()
  flow.addSelectedNodes([node])
  return true
}

async function locateShot(shotId: string) {
  if (!selectShot(shotId)) return
  await flow.fitView({ nodes: [shotId], padding: 0.25, maxZoom: 1.15 })
}

function openShot(shotId: string) {
  if (viewEnabled.value && (activeShotId.value === shotId || selectShot(shotId))) emit('openShot', shotId)
}

function moveNodes(changes: NodeChange[]) {
  if (editEnabled.value && changes.some(change => change.type === 'position' && change.position !== undefined)) dirty.value = true
}

function newPosition() {
  const rect = frame.value?.getBoundingClientRect()
  const offset = (nodeCount.value % 6) * 20
  const position = rect ? flow.screenToFlowCoordinate({ x: rect.left + rect.width / 2 + offset, y: rect.top + rect.height / 2 + offset })
    : { x: offset, y: offset }
  return { x: positionWithLimit(position.x), y: positionWithLimit(position.y) }
}

function addNote() {
  if (!editEnabled.value || nodeCount.value >= nodeLimit) return
  const node: DirectorCanvasNode = { id: crypto.randomUUID(), kind: 'note', text: '新便签', ...newPosition() }
  addNode(node)
}

function addAsset() {
  const option = assetOptions.value.find(asset => asset.key === assetChoice.value)
  if (!editEnabled.value || !option || nodeCount.value >= nodeLimit) return
  addNode({ id: crypto.randomUUID(), kind: 'asset', assetId: option.assetId, versionId: option.versionId, ...newPosition() })
  assetChoice.value = ''
}

function addNode(node: DirectorCanvasNode) {
  clearSelection()
  flow.addNodes(flowNode(node))
  const added = flow.findNode(node.id)
  if (added) flow.addSelectedNodes([added])
  dirty.value = true
}

function updateNote(event: Event) {
  const note = selectedNote.value
  if (!editEnabled.value || !note) return
  const text = (event.currentTarget as HTMLTextAreaElement).value
  if (text === note.text) return
  flow.updateNodeData(note.id, { text })
  dirty.value = true
}

function connect({ source, target }: Connection) {
  if (!editEnabled.value || !source || !target || source === target || flow.getEdges.value.length >= edgeLimit
    || flow.getEdges.value.some(edge => edge.source === source && edge.target === target)) return
  flow.addEdges({ id: crypto.randomUUID(), source, target })
  dirty.value = true
}

function removeSelected() {
  if (!editEnabled.value || (!selectedNodes.value.length && !selectedEdges.value.length)) return
  if (selectedEdges.value.length) flow.removeEdges(selectedEdges.value)
  if (selectedNodes.value.length) flow.removeNodes(selectedNodes.value, true)
  dirty.value = true
}

async function fitCanvas() {
  if (viewEnabled.value && nodeCount.value) await flow.fitView({ padding: 0.18, maxZoom: 1 })
}

async function organize() {
  if (!editEnabled.value || nodeCount.value < 2) return
  arranging.value = true
  error.value = ''
  try {
    const result = await arrangeCanvas(flow, abort.signal)
    if (result?.arrangedNodeIds.length) dirty.value = true
  } catch {
    if (!abort.signal.aborted) error.value = '暂时无法整理节点，请重试。'
  } finally {
    arranging.value = false
  }
}

function warnOnExit(event: BeforeUnloadEvent) {
  if (dirty.value) event.preventDefault()
}

function addNewShotNodes() {
  const nodes = flow.getNodes.value
  const nodeIds = new Set(nodes.map(node => node.id))
  const missing = props.shots.filter(shot => !nodeIds.has(shot.id))
  if (!missing.length) return
  const top = nodes.reduce((bottom, node) => Math.max(bottom, node.position.y + 170), 0)
  flow.addNodes(missing.map((shot, index) => flowNode({
    id: shot.id, kind: 'shot', shotId: shot.id,
    x: (index % 4) * 270, y: positionWithLimit(top + Math.floor(index / 4) * 170),
  })))
}

watch(dirty, value => emit('unsaved', value), { flush: 'sync' })
watch(flow.viewport, boundViewport)
watch(() => props.shots, () => {
  if (props.active && revision.value !== undefined) addNewShotNodes()
})
watch(() => props.active, async active => {
  if (!active) {
    stopProduction()
    return
  }
  void refreshProduction()
  await nextTick()
  if (dirty.value) addNewShotNodes()
  else await loadBoard(revision.value !== undefined)
}, { immediate: true })
window.addEventListener('beforeunload', warnOnExit)
onBeforeUnmount(() => {
  abort.abort()
  stopProduction()
  window.removeEventListener('beforeunload', warnOnExit)
})
</script>

<template>
  <section class="director-canvas" aria-label="专业画布">
    <div class="canvas-toolbar">
      <div class="canvas-actions">
        <button type="button" class="button secondary" :disabled="!editEnabled || nodeCount >= nodeLimit" @click="addNote">
          <StickyNote :size="16" aria-hidden="true" /> 添加便签
        </button>
        <div v-if="assetOptions.length" class="canvas-asset-picker">
          <label class="canvas-asset-label" for="director-canvas-asset">资产版本</label>
          <select id="director-canvas-asset" v-model="assetChoice" :disabled="!editEnabled || nodeCount >= nodeLimit">
            <option value="">选择获批版本</option>
            <option v-for="asset in assetOptions" :key="asset.key" :value="asset.key">{{ asset.label }}</option>
          </select>
          <button type="button" class="button secondary" :disabled="!editEnabled || !assetChoice || nodeCount >= nodeLimit" @click="addAsset">
            <Layers3 :size="16" aria-hidden="true" /> 添加资产
          </button>
        </div>
      </div>
      <div class="canvas-actions">
        <button type="button" class="button secondary" :disabled="productionLoading" @click="refreshProduction">
          <RefreshCw :size="16" aria-hidden="true" /> 刷新生成结果
        </button>
        <button type="button" class="button secondary" :disabled="!editEnabled || nodeCount < 2" @click="organize">
          <LayoutGrid :size="16" aria-hidden="true" /> 整理节点
        </button>
        <button type="button" class="button primary" :disabled="!canSave" @click="saveBoard">
          <Save :size="16" aria-hidden="true" /> 保存画布
        </button>
      </div>
    </div>
    <p v-if="productionError" class="feedback error" role="alert">{{ productionError }}</p>
    <div v-if="status || error" class="canvas-feedback">
      <p v-if="status" class="muted" role="status">{{ status }}</p>
      <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
      <button v-if="conflict || (revision === undefined && error)" type="button" class="button secondary" :disabled="loading || saving" @click="loadBoard()">
        <RefreshCw :size="16" aria-hidden="true" /> {{ conflict ? '放弃本地改动并载入最新画布' : '重新载入画布' }}
      </button>
    </div>
    <div class="canvas-workspace">
      <DirectorCanvasNavigator class="canvas-navigator" :shots="shots" :active-shot-id="activeShotId" :disabled="!viewEnabled"
        @locate-shot="locateShot" @open-shot="openShot">
        <button v-if="canCreateShots" type="button" class="button secondary" :disabled="!editEnabled" @click="emit('createShots')">
          <Plus :size="16" aria-hidden="true" /> 从剧本创建镜头
        </button>
      </DirectorCanvasNavigator>
      <div ref="frame" class="canvas-frame">
        <VueFlow :id="flowId" :default-viewport="initialViewport" :min-zoom="minZoom" :max-zoom="maxZoom"
          :node-extent="nodeExtent" :delete-key-code="null" :default-edge-options="edgeOptions"
          :nodes-draggable="editEnabled" :nodes-connectable="editEnabled" :pan-on-drag="viewEnabled"
          :zoom-on-scroll="viewEnabled" :zoom-on-pinch="viewEnabled" :zoom-on-double-click="false"
          @init="initialize" @nodes-initialized="fitInitialView" @nodes-change="moveNodes" @connect="connect">
          <template #node-studio="{ data, selected }">
            <DirectorCanvasNodeCard :node="data" :title="nodeTitle(data)" :description="nodeDescription(data)"
              :selected="selected" :archived="isArchivedShot(data)" :project-id="projectId"
              :can-open="viewEnabled"
              :shot-number="data.kind === 'shot' ? shotNumbers.get(data.shotId) : undefined"
              :production="data.kind === 'shot' ? production.get(data.shotId) : undefined" @open-shot="openShot" />
          </template>
          <Background :gap="22" :size="1" pattern-color="var(--line)" />
          <MiniMap v-if="nodeCount && showMiniMap" :pannable="viewEnabled" :zoomable="viewEnabled" :width="128" :height="88" />
        </VueFlow>
        <p v-if="!loading && revision !== undefined && !nodeCount" class="canvas-empty muted">当前画布没有节点。</p>
        <div v-if="nodeCount" class="canvas-view-controls" role="group" aria-label="画布视图">
          <button type="button" class="icon-button" aria-label="缩小画布" title="缩小画布"
            :disabled="!viewEnabled || zoom <= minZoom" @click="flow.zoomOut()">
            <Minus :size="16" aria-hidden="true" />
          </button>
          <span class="canvas-zoom" aria-label="画布缩放比例">{{ zoomPercent }}%</span>
          <button type="button" class="icon-button" aria-label="放大画布" title="放大画布"
            :disabled="!viewEnabled || zoom >= maxZoom" @click="flow.zoomIn()">
            <Plus :size="16" aria-hidden="true" />
          </button>
          <button type="button" class="icon-button canvas-fit" :disabled="!viewEnabled" aria-label="适应视图" title="适应视图" @click="fitCanvas">
            <Crosshair :size="16" aria-hidden="true" />
          </button>
          <button type="button" class="icon-button canvas-map-toggle" :disabled="!viewEnabled" aria-label="小地图" title="小地图"
            :aria-pressed="showMiniMap" @click="miniMapPreference = !showMiniMap">
            <MapIcon :size="16" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
    <div v-if="selectedNote || selectedNodes.length || selectedEdges.length" class="canvas-selection">
      <label v-if="selectedNote">便签内容
        <textarea :value="selectedNote.text" :maxlength="noteLimit" rows="3" :disabled="!editEnabled" @input="updateNote" />
      </label>
      <button type="button" class="button secondary" :disabled="!editEnabled" @click="removeSelected">
        <Trash2 :size="16" aria-hidden="true" /> 移除所选节点或连线
      </button>
    </div>
  </section>
</template>

<style scoped>
.director-canvas {
  --director-canvas-height: clamp(380px, 69vh, 820px);
  display: grid;
  gap: 10px;
  min-width: 0;
  container-type: inline-size;
}
.canvas-toolbar, .canvas-actions, .canvas-asset-picker, .canvas-feedback { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.canvas-toolbar { justify-content: space-between; }
.canvas-asset-label { font-size: 12px; }
.canvas-asset-picker select { width: auto; min-width: 135px; max-width: min(240px, 65vw); }
.canvas-feedback p { margin: 0; }
.canvas-workspace {
  display: grid;
  grid-template-columns: minmax(175px, 215px) minmax(0, 1fr);
  grid-template-rows: var(--director-canvas-height);
  gap: 10px;
}
.canvas-frame {
  position: relative;
  min-width: 0;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--shell);
}
.canvas-frame :deep(.vue-flow) { --vf-connection-path: var(--accent); --vf-edge: var(--muted); --vf-handle: var(--accent); }
.canvas-frame :deep(.vue-flow__minimap) { background: var(--panel); border: 1px solid var(--line); border-radius: 7px; }
.canvas-view-controls {
  position: absolute;
  bottom: 14px;
  left: 14px;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  box-shadow: 0 2px 12px #0004;
}
.canvas-view-controls .icon-button { width: 34px; height: 34px; }
.canvas-zoom { min-width: 42px; text-align: center; font-size: 12px; font-variant-numeric: tabular-nums; }
.canvas-view-controls .canvas-fit { margin-left: 3px; border-left: 1px solid var(--line); border-radius: 0 6px 6px 0; }
.canvas-map-toggle[aria-pressed='true'] { color: var(--accent); }
.canvas-empty { position: absolute; inset: 0; display: grid; place-content: center; margin: 0; pointer-events: none; }
.canvas-selection {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 12px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
}
.canvas-selection label { display: grid; flex: 1 0 min(100%, 240px); gap: 5px; }
@container (max-width: 680px) {
  .canvas-workspace { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto var(--director-canvas-height); }
  .canvas-navigator { max-height: clamp(170px, 35vh, 240px); }
}
@container (max-width: 440px) {
  .canvas-map-toggle, .canvas-frame :deep(.vue-flow__minimap) { display: none; }
}
</style>
