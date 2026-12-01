<script setup lang="ts">
import { Images, RefreshCw } from '@lucide/vue'
import { computed } from 'vue'
import type { AssetImageBatchView } from '../../../shared/asset-image-batch'

const props = defineProps<{
  view?: AssetImageBatchView
  pendingUnits?: number
  submitting: boolean
  busy: boolean
  loadError: string
  actionError: string
}>()
const emit = defineEmits<{ submit: []; refresh: [] }>()
const stateLabels = {
  approved: '已确认', reuse: '已有图可复用', generate: '待生成', adopt: '接入已有任务',
  waiting: '等待排队', queued: '排队中', running: '生成中', uncertain: '核对结果', failed: '可重试', blocked: '需处理',
} as const
const summary = computed(() => {
  const items = props.view?.items ?? []
  return {
    ready: items.filter(item => item.state === 'approved').length,
    reuse: items.filter(item => item.state === 'reuse').length,
    missing: items.filter(item => item.state === 'generate' || item.state === 'failed').length,
    adopt: items.filter(item => item.state === 'adopt').length,
    active: items.filter(item => ['adopt', 'waiting', 'queued', 'running', 'uncertain'].includes(item.state)).length,
    blocked: items.filter(item => item.state === 'blocked').length,
  }
})
const complete = computed(() => props.view && summary.value.ready === props.view.items.length)
const insufficient = computed(() => props.view && BigInt(props.view.availableUnits) < BigInt(props.view.estimatedUnits))
const actionLabel = computed(() => {
  if (summary.value.missing) return `一键生成 ${summary.value.missing} 张缺失参考图`
  if (summary.value.reuse) return `确认并复用 ${summary.value.reuse} 张已有参考图`
  if (summary.value.adopt) return '接入已有参考图任务'
  return '继续处理参考图任务'
})
</script>

<template>
  <section class="batch-panel" aria-label="批量完成资产参考图" :aria-busy="submitting">
    <template v-if="view">
      <div class="batch-summary">
        <strong>资产参考图批量生成</strong>
        <span>已确认 {{ summary.ready }} / {{ view.items.length }} 项</span>
        <span v-if="summary.reuse">复用 {{ summary.reuse }} 项</span>
        <span v-if="summary.missing">待生成 {{ summary.missing }} 项</span>
        <span v-if="summary.active">任务中 {{ summary.active }} 项</span>
        <span v-if="summary.blocked">需处理 {{ summary.blocked }} 项</span>
      </div>
      <p v-if="!complete">一次确认会批量提交缺图任务并复用已有参考图。生成结果自动进入正式版本，失败项可再次批量提交。</p>
      <p v-if="!complete" class="batch-cost">
        <strong>预计 {{ view.estimatedUnits }} 点</strong> · 可用 {{ view.availableUnits }} 点<span v-if="view.modelName"> · {{ view.modelName }}</span>
      </p>
      <p v-if="insufficient" class="feedback error">可用点数不足，可以先上传已有参考图，或补充额度后刷新。</p>
      <details class="batch-items">
        <summary>查看本次处理的 {{ view.items.length }} 项资产</summary>
        <ul>
          <li v-for="item in view.items" :key="item.assetId">
            <div class="batch-item-copy">
              <span>{{ item.name }}</span>
              <small v-if="item.detail">{{ item.detail }}</small>
            </div>
            <span class="batch-item-state">{{ stateLabels[item.state] }}</span>
          </li>
        </ul>
      </details>
    </template>
    <p v-else-if="!loadError" role="status">正在核对必需资产和生成点数…</p>
    <p v-if="actionError" class="feedback error" role="alert">{{ actionError }}</p>
    <p v-if="loadError" class="feedback error" role="alert">{{ loadError }}</p>
    <div v-if="pendingUnits !== undefined || !complete || loadError" class="batch-actions">
      <button v-if="pendingUnits !== undefined" type="button" class="button primary" :disabled="busy || submitting" @click="emit('submit')">
        {{ submitting ? '正在提交…' : '核对上次提交' }}（{{ pendingUnits }} 点）
      </button>
      <button v-else-if="view && !complete" type="button" class="button primary"
        :disabled="busy || submitting || Boolean(loadError) || !view.canSubmit" @click="emit('submit')">
        <Images :size="16" aria-hidden="true" /> {{ actionLabel }}（{{ view.estimatedUnits }} 点）
      </button>
      <button v-if="view || loadError" type="button" class="button secondary" :disabled="submitting" @click="emit('refresh')">
        <RefreshCw :size="14" aria-hidden="true" /> 刷新进度
      </button>
    </div>
  </section>
</template>

<style scoped>
.batch-panel { position: sticky; top: calc(var(--film-progress-height) + 6px); z-index: 4; display: grid; min-width: 0; gap: 8px; padding: 14px; border: 1px solid color-mix(in srgb, var(--accent) 48%, var(--line)); border-radius: 10px; background: var(--panel); box-shadow: 0 10px 28px rgb(0 0 0 / 28%); }
.batch-summary, .batch-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 7px 14px; }
.batch-summary span, .batch-panel p { color: var(--muted); font-size: .85rem; }
.batch-summary strong, .batch-cost strong { color: var(--ink); }
.batch-panel p { margin: 0; }
.batch-items { color: var(--muted); font-size: .8rem; }
.batch-items summary { width: fit-content; cursor: pointer; }
.batch-items ul { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 4px 16px; max-height: 25dvh; overflow-y: auto; margin: 8px 0 0; padding: 0; list-style: none; }
.batch-items li { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; min-width: 0; }
.batch-item-copy { display: grid; min-width: 0; gap: 2px; }
.batch-item-copy > span { color: var(--ink); overflow-wrap: anywhere; }
.batch-item-copy small { color: var(--muted); overflow-wrap: anywhere; }
.batch-item-state { flex: 0 0 auto; text-align: right; }
@media (max-width: 640px) {
  .batch-panel { padding: 11px; }
}
@media (max-height: 600px) {
  .batch-panel { position: static; }
}
</style>
