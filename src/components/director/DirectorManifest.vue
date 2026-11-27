<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { ClipboardList, LockKeyhole } from '@lucide/vue'
import type { ManifestCompileInput, ShotManifest } from '../../../shared/domain.js'
import DirectorBindingConstraints from './DirectorBindingConstraints.vue'
import DirectorContinuityReview from './DirectorContinuityReview.vue'
import DirectorGenerationPlan from './DirectorGenerationPlan.vue'

const props = defineProps<{
  manifests: ShotManifest[]
  busy: boolean
  dirty: boolean
  hasCurrentManifest: boolean
  archived: boolean
  currentStateManifestIds: ReadonlySet<string>
}>()

const emit = defineEmits<{ compile: [input: ManifestCompileInput]; resultReady: []; usageChanged: [] }>()
const selectedId = shallowRef('')
const kind = shallowRef<NonNullable<ManifestCompileInput['kind']>>(props.manifests[0]?.generation?.kind ?? 'image')
const seed = shallowRef<number | ''>(props.manifests[0]?.generation?.parameters.seed ?? '')
const useApprovedImage = shallowRef(Boolean(props.manifests[0]?.generation?.sourceImage))
const outputLabels = { image: '图片', video: '视频' }
const maxSeed = 4_294_967_295
const validSeed = computed(() => seed.value === '' || (Number.isInteger(seed.value) && seed.value >= 0 && seed.value <= maxSeed))
const manifest = computed(() =>
  props.manifests.find((entry) => entry.id === selectedId.value) ?? props.manifests[0],
)
const earlierManifests = computed(() => props.manifests.slice(1))
const stateStatus = computed(() => {
  const entry = manifest.value
  if (!entry?.stateSnapshot) return '旧版清单未固定剧情状态。'
  return props.currentStateManifestIds.has(entry.id) ? '与当前剧情状态一致' : '剧情状态已更新'
})
const manifestCharacters = computed(() => manifest.value?.assets.flatMap(asset =>
  asset.type === 'character' ? [{ id: asset.id, name: asset.name }] : [],
) ?? [])
const styleSource = computed(() => {
  const snapshot = manifest.value
  if (!snapshot) return ''
  const binding = snapshot.projectStyle
  if (binding) {
    const asset = snapshot.assets.find(entry => entry.id === binding.assetId && entry.version.id === binding.versionId)
    return asset ? `继承项目默认画风 · ${asset.name}` : '继承项目默认画风'
  }
  const style = snapshot.assets.find(entry => entry.type === 'style')
  return style ? `镜头指定 · ${style.name}` : ''
})
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
})

function mediaUrl(projectId: string, mediaId: string) {
  return `/api/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}`
}

function compile() {
  if (props.archived || props.busy || props.dirty || !validSeed.value) return
  selectedId.value = ''
  emit('compile', {
    kind: kind.value,
    ...(seed.value === '' ? {} : { seed: seed.value }),
    ...(kind.value === 'video' && useApprovedImage.value ? { useApprovedImage: true } : {}),
  })
}
</script>

<template>
  <aside class="manifest-panel" aria-label="镜头生产清单">
    <header class="manifest-header">
      <ClipboardList :size="18" aria-hidden="true" />
      <h2>镜头生产清单</h2>
    </header>
    <div class="manifest-body">
      <p class="manifest-help">
        {{ archived ? '归档镜头的生产清单。' : dirty ? '先保存镜头，再创建生产清单。'
          : manifests.length && !hasCurrentManifest ? '可为当前镜头设置与剧情状态创建新清单。'
            : '清单固定创建时的剧本、剧情状态和资产版本。' }}
      </p>
      <form v-if="!archived" class="compile-form" @submit.prevent="compile">
        <fieldset :disabled="busy || dirty" class="compile-fields">
          <label>输出类型
            <select v-model="kind">
              <option value="image">图片</option>
              <option value="video">视频</option>
            </select>
          </label>
          <label>随机种子（可选）
            <input v-model="seed" type="number" min="0" :max="maxSeed" step="1" placeholder="不指定" />
          </label>
          <label v-if="kind === 'video'" class="source-image-choice">
            <input v-model="useApprovedImage" type="checkbox" />
            使用当前正式图片作为首帧
          </label>
          <p v-if="!validSeed" class="manifest-help" role="status">请输入 0 至 4,294,967,295 的整数。</p>
          <button type="submit" class="button secondary" :disabled="!validSeed">
            <LockKeyhole :size="15" aria-hidden="true" /> 创建生产清单
          </button>
        </fieldset>
        <p class="manifest-help">此操作仅保存清单，生成与计费需另行确认。</p>
      </form>
      <template v-if="manifest">
        <label v-if="earlierManifests.length" class="manifest-select">
          历史清单
          <select v-model="selectedId">
            <option value="">最新清单</option>
            <option v-for="(entry, index) in earlierManifests" :key="entry.id" :value="entry.id">
              清单 {{ earlierManifests.length - index }} · {{ dateFormat.format(new Date(entry.createdAt)) }}
            </option>
          </select>
        </label>
        <dl class="snapshot-info">
          <div><dt>创建时间</dt><dd>{{ dateFormat.format(new Date(manifest.createdAt)) }}</dd></div>
          <div><dt>镜头</dt><dd>{{ manifest.shot.title }}</dd></div>
          <div><dt>规格</dt><dd>{{ manifest.shot.seconds }} 秒 · {{ manifest.shot.aspect }}</dd></div>
          <div v-if="manifest.generation"><dt>输出类型</dt><dd>{{ outputLabels[manifest.generation.kind] }}</dd></div>
          <div v-if="manifest.generation?.parameters.seed !== undefined"><dt>随机种子</dt><dd>{{ manifest.generation.parameters.seed }}</dd></div>
          <div v-if="manifest.generation?.sourceImage">
            <dt>锁定首帧</dt>
            <dd>
              <a :href="mediaUrl(manifest.projectId, manifest.generation.sourceImage.mediaId)" target="_blank" rel="noopener noreferrer">
                查看首帧图片
              </a>
            </dd>
          </div>
          <div v-if="manifest.referenceMedia"><dt>参考素材</dt><dd>{{ manifest.referenceMedia.length }} 项</dd></div>
          <div><dt>来源场次</dt><dd>{{ manifest.source.title }}</dd></div>
          <div v-if="styleSource"><dt>画风来源</dt><dd>{{ styleSource }}</dd></div>
          <div><dt>镜头内容</dt><dd class="snapshot-text">{{ manifest.shot.description }}</dd></div>
          <div v-if="manifest.shot.composition">
            <dt>构图与运镜</dt><dd class="snapshot-text">{{ manifest.shot.composition }}</dd>
          </div>
        </dl>
        <details class="snapshot-details">
          <summary>{{ manifest.shot.sourceRange ? '剧本来源片段' : '剧本来源场次' }}</summary>
          <p class="snapshot-text">{{ manifest.source.text }}</p>
        </details>
        <details v-if="manifest.stateSnapshot" class="snapshot-details">
          <summary>剧情快照 · {{ manifest.stateSnapshot.appliedSequences.length }} 条事件</summary>
          <p>{{ stateStatus }}</p>
          <p v-if="manifest.stateSnapshot.appliedSequences.length">已应用事件 {{ manifest.stateSnapshot.appliedSequences.join('、') }}</p>
          <p>快照校验值 <code>{{ manifest.stateSnapshot.sha256 }}</code></p>
        </details>
        <p v-else class="manifest-help">{{ stateStatus }}</p>
        <details class="snapshot-details" open>
          <summary>资产快照 · {{ manifest.assets.length }} 项</summary>
          <ul v-if="manifest.assets.length" class="snapshot-assets">
            <li v-for="asset in manifest.assets" :key="asset.id">
              <strong>{{ asset.name }}</strong>
              <code class="version-id" :title="asset.version.id">{{ asset.version.id.slice(0, 8) }}</code>
              <p>{{ asset.version.description }}</p>
              <p v-if="asset.direction" class="asset-direction">{{ asset.direction }}</p>
              <p class="muted">{{ asset.localChange === 'allowed' ? '允许局部修改' : '局部修改已锁定' }}</p>
              <DirectorBindingConstraints v-if="asset.constraints" :kind="asset.constraints.kind" :model-value="asset.constraints"
                :characters="manifestCharacters" read-only />
              <div v-if="asset.media?.length" class="snapshot-media" role="group" :aria-label="`${asset.name}的参考图`">
                <a
                  v-for="image in asset.media" :key="image.id" :href="mediaUrl(manifest.projectId, image.id)"
                  target="_blank" rel="noopener noreferrer" :title="image.filename"
                  :aria-label="`在新标签页打开参考图 ${image.filename}`"
                >
                  <img :src="mediaUrl(manifest.projectId, image.id)" :alt="image.filename" loading="lazy" decoding="async" />
                </a>
              </div>
            </li>
          </ul>
          <p v-else>创建时未绑定资产。</p>
        </details>
        <div class="manifest-hash">
          <span>清单校验值</span>
          <code>{{ manifest.hash }}</code>
        </div>
        <DirectorContinuityReview :key="manifest.id" :manifest="manifest" :archived="archived" :busy="busy" />
        <DirectorGenerationPlan v-if="manifest.generation" :key="`generation-${manifest.id}`"
          :manifest="manifest" :kind="manifest.generation.kind" :busy="busy || dirty" :archived="archived"
          @result-ready="emit('resultReady')" @usage-changed="emit('usageChanged')" />
      </template>
      <div v-else class="manifest-empty">
        <ClipboardList :size="22" aria-hidden="true" />
        <span>还没有生产清单</span>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.manifest-panel {
  overflow: hidden;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 14px;
}

.manifest-header {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 17px 19px;
  border-bottom: 1px solid var(--line);
}

.manifest-header svg { color: var(--accent); flex: none; }
.manifest-header h2 { font-size: 15px; margin: 0; }
.manifest-body { display: grid; gap: 13px; padding: 16px 19px 19px; }
.manifest-help { margin: 0; color: var(--muted); font-size: 13px; line-height: 1.55; }
.compile-form, .compile-fields { display: grid; gap: 8px; }
.compile-fields { min-width: 0; margin: 0; padding: 0; border: 0; }
.compile-fields label { display: grid; gap: 5px; font-size: 12px; }
.compile-fields .source-image-choice { display: flex; align-items: center; gap: 8px; }
.source-image-choice input { width: auto; margin: 0; }
.compile-fields .button { justify-content: center; }
.manifest-select { display: grid; gap: 6px; font-size: 12px; }
.manifest-select select { min-width: 0; width: 100%; }
.snapshot-info { display: grid; gap: 10px; margin: 0; overflow-wrap: anywhere; }
.snapshot-info > div { display: grid; grid-template-columns: 5.3em minmax(0, 1fr); gap: 8px; }
.snapshot-info dt { color: var(--muted); font-size: 12px; }
.snapshot-info dd { margin: 0; font-size: 13px; }
.snapshot-text { white-space: pre-wrap; }

.snapshot-details {
  padding-top: 10px;
  border-top: 1px solid var(--line);
  font-size: 13px;
  overflow-wrap: anywhere;
}

.snapshot-details summary { cursor: pointer; }
.snapshot-details p { margin: 7px 0 0; color: var(--muted); line-height: 1.5; }
.snapshot-assets { display: grid; gap: 12px; margin: 12px 0 0; padding: 0; list-style: none; }
.snapshot-assets strong { font-size: 13px; }
.version-id { margin-left: 7px; color: var(--muted); font-size: 11px; }
.snapshot-assets .asset-direction { color: var(--ink); }
.snapshot-media { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.snapshot-media a { display: block; border: 1px solid var(--line); border-radius: 6px; }
.snapshot-media a:hover, .snapshot-media a:focus-visible { border-color: var(--accent); }
.snapshot-media img { display: block; width: 64px; height: 52px; border-radius: 5px; object-fit: cover; }
.manifest-hash { display: grid; gap: 4px; color: var(--muted); font-size: 12px; }
.manifest-hash code { font: 11px/1.6 ui-monospace, monospace; overflow-wrap: anywhere; }

.manifest-empty {
  display: grid;
  min-height: 118px;
  place-content: center;
  justify-items: center;
  gap: 8px;
  border: 1px dashed var(--line);
  border-radius: 8px;
  color: var(--muted);
  font-size: 13px;
}
</style>
