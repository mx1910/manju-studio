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
const summary = computed(() => {
  const items = props.view?.items ?? []
  return {
    ready: items.filter(item => item.state === 'approved').length,
    reuse: items.filter(item => item.state === 'reuse').length,
    missing: items.filter(item => item.state === 'generate' || item.state === 'failed').length,
    active: items.filter(item => ['adopt', 'waiting', 'queued', 'running', 'uncertain'].includes(item.state)).length,
    blocked: items.filter(item => item.state === 'blocked').length,
  }
})
const complete = computed(() => props.view && summary.value.ready === props.view.items.length)
const insufficient = computed(() => props.view && BigInt(props.view.availableUnits) < BigInt(props.view.estimatedUnits))
</script>

<template>
  <section class="batch-panel" aria-label="批量完成资产参考图" :aria-busy="submitting">
    <template v-if="view">
      <div class="batch-summary">
        <strong>已就绪 {{ summary.ready }} / {{ view.items.length }} 项</strong>
        <span v-if="summary.reuse">可复用 {{ summary.reuse }} 项</span>
        <span v-if="summary.missing">待生成 {{ summary.missing }} 项</span>
        <span v-if="summary.active">任务中 {{ summary.active }} 项</span>
        <span v-if="summary.blocked">需处理 {{ summary.blocked }} 项</span>
      </div>
      <p v-if="!complete">确认后统一采用已有参考图，缺图的资产按清单生成并自动批准。已有任务会继续使用。</p>
      <p v-if="!complete" class="batch-cost">
        <strong>本次预计 {{ view.estimatedUnits }} 点</strong> · 可用 {{ view.availableUnits }} 点<span v-if="view.modelName"> · {{ view.modelName }}</span>
      </p>
      <p v-if="insufficient" class="feedback error">可用点数不足，可以先上传已有参考图，或补充额度后刷新。</p>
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
        <Images :size="16" aria-hidden="true" /> 批量完成资产参考图（{{ view.estimatedUnits }} 点）
      </button>
      <button v-if="view || loadError" type="button" class="button secondary" :disabled="submitting" @click="emit('refresh')">
        <RefreshCw :size="14" aria-hidden="true" /> 刷新进度
      </button>
    </div>
  </section>
</template>

<style scoped>
.batch-panel { display: grid; min-width: 0; gap: 8px; padding: 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); }
.batch-summary, .batch-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 7px 14px; }
.batch-summary span, .batch-panel p { color: var(--muted); font-size: .85rem; }
.batch-summary strong, .batch-cost strong { color: var(--ink); }
.batch-panel p { margin: 0; }
</style>
