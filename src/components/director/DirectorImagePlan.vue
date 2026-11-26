<script setup lang="ts">
import { onBeforeUnmount, shallowRef } from 'vue'
import { Image as ImageIcon } from '@lucide/vue'
import type { GenerationJob, ShotImagePlan, ShotManifest } from '../../../shared/domain.js'
import { ApiError, api, json } from '../../api'

const props = defineProps<{ manifest: ShotManifest; busy: boolean }>()
const plan = shallowRef<ShotImagePlan>()
const checking = shallowRef(false)
const submitting = shallowRef(false)
const submittedJob = shallowRef<GenerationJob>()
const error = shallowRef('')
const request = new AbortController()
const requestIds = new Map<string, string>()
const { id, hash, projectId, shot } = props.manifest
const path = `/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shot.id)}/image-plan`
onBeforeUnmount(() => request.abort())

function pendingRequestId(key: string) {
  const inMemory = requestIds.get(key)
  if (inMemory) return inMemory
  let stored: string | null = null
  try { stored = sessionStorage.getItem(key) } catch { /* Storage may be disabled. */ }
  const requestId = stored && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(stored)
    ? stored : crypto.randomUUID()
  requestIds.set(key, requestId)
  try { sessionStorage.setItem(key, requestId) } catch { /* The in-memory request still supports retry. */ }
  return requestId
}

async function checkPlan() {
  if (props.busy || checking.value || submitting.value) return
  checking.value = true
  error.value = ''
  plan.value = undefined
  submittedJob.value = undefined
  const query = new URLSearchParams({ manifestId: id })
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

async function confirmGeneration(model: ShotImagePlan['models'][number]) {
  const expectedUnits = model.estimatedUnits
  if (props.busy || checking.value || submitting.value || submittedJob.value || !plan.value
    || model.incompatibilities.length || expectedUnits === null) return
  const { providerId, modelId } = model
  const key = `manju:image-confirmation:${JSON.stringify([projectId, id, providerId, modelId, expectedUnits])}`
  const requestId = pendingRequestId(key)
  submitting.value = true
  error.value = ''
  try {
    const job = await api<GenerationJob>(`${path}/confirm`, {
      ...json('POST', { manifestId: id, manifestHash: hash, providerId, modelId, expectedUnits, requestId }),
      signal: request.signal,
    })
    if (job.projectId !== projectId || job.shotId !== shot.id || job.manifestId !== id
      || job.kind !== 'image' || job.reservedUnits !== expectedUnits) {
      throw new ApiError(409, '任务回执与当前确认的镜头不一致，请重试同一请求。')
    }
    requestIds.delete(key)
    try { sessionStorage.removeItem(key) } catch { /* Storage may be disabled. */ }
    submittedJob.value = job
  } catch (cause) {
    if (!request.signal.aborted) error.value = cause instanceof ApiError ? cause.message : '暂时无法确认生成任务，请重试。'
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <section class="image-plan" aria-label="图片生成准备" :aria-busy="checking || submitting">
    <button type="button" class="button secondary" :disabled="busy || checking || submitting" @click="checkPlan">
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
          <button v-else-if="model.estimatedUnits !== null" type="button" class="button secondary confirm-image"
            :disabled="busy || submitting || Boolean(submittedJob)" @click="confirmGeneration(model)">
            确认生成 · {{ model.estimatedUnits }} 单位
          </button>
          <p v-else>当前未提供用量估算。</p>
        </li>
      </ul>
      <p v-if="submitting" role="status">正在确认生成任务…</p>
      <p v-if="submittedJob" role="status">已提交图片任务 <code>{{ submittedJob.id }}</code>。</p>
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
.confirm-image { display: flex; margin-top: 7px; }
.plan-result code { overflow-wrap: anywhere; }
</style>
