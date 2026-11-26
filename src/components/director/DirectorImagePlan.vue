<script setup lang="ts">
import { onBeforeUnmount, shallowRef } from 'vue'
import { Image as ImageIcon } from '@lucide/vue'
import type { ShotImagePlan, ShotManifest } from '../../../shared/domain.js'
import { ApiError, api } from '../../api'

const props = defineProps<{ manifest: ShotManifest; busy: boolean }>()
const plan = shallowRef<ShotImagePlan>()
const checking = shallowRef(false)
const error = shallowRef('')
const request = new AbortController()
onBeforeUnmount(() => request.abort())

async function checkPlan() {
  if (props.busy || checking.value) return
  checking.value = true
  error.value = ''
  plan.value = undefined
  const { id, hash, projectId, shot } = props.manifest
  const query = new URLSearchParams({ manifestId: id })
  const path = `/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shot.id)}/image-plan`
  try {
    const result = await api<ShotImagePlan>(`${path}?${query}`, { signal: request.signal })
    if (result.manifestId !== id || result.manifestHash !== hash) throw new ApiError(409, '清单已变化，请重新选择后检查。')
    plan.value = result
  } catch (cause) {
    if (!request.signal.aborted) error.value = cause instanceof ApiError ? cause.message : '暂时无法检查图片生成条件。'
  } finally {
    checking.value = false
  }
}
</script>

<template>
  <section class="image-plan" aria-label="图片生成准备" :aria-busy="checking">
    <button type="button" class="button secondary" :disabled="busy || checking" @click="checkPlan">
      <ImageIcon :size="15" aria-hidden="true" /> {{ checking ? '正在检查…' : '检查图片生成条件' }}
    </button>
    <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
    <div v-if="plan" class="plan-result" aria-live="polite">
      <p>画幅 {{ plan.aspect }} · 锁定参考图 {{ plan.referenceCount }} 张<span v-if="plan.seed !== undefined"> · 种子 {{ plan.seed }}</span></p>
      <p v-if="!plan.models.length">图片生成服务待配置。</p>
      <ul v-else class="model-options">
        <li v-for="model in plan.models" :key="`${model.providerId}/${model.modelId}`">
          <strong>{{ model.providerName }} · {{ model.modelName }}</strong>
          <ul v-if="model.incompatibilities.length">
            <li v-for="detail in model.incompatibilities" :key="detail">{{ detail }}</li>
          </ul>
          <p v-else-if="model.estimatedUnits !== null">预计用量 {{ model.estimatedUnits }} 单位</p>
          <p v-else>当前未提供用量估算。</p>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.image-plan, .plan-result, .model-options { display: grid; gap: 7px; }
.image-plan { min-width: 0; padding-top: 12px; border-top: 1px solid var(--line); }
.image-plan .button { justify-self: start; }
.plan-result { color: var(--muted); font-size: 12px; line-height: 1.5; }
.plan-result p, .model-options { margin: 0; }
.model-options { list-style: none; padding: 0; }
.model-options > li { padding: 8px; border: 1px solid var(--line); border-radius: 8px; }
</style>
