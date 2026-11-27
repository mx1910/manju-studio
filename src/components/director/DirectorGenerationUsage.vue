<script setup lang="ts">
import { onBeforeUnmount, shallowRef, watch } from 'vue'
import type { GenerationUsage } from '../../../shared/domain.js'
import { ApiError, api } from '../../api'

const props = defineProps<{ projectId: string; refreshVersion: number }>()
const usage = shallowRef<GenerationUsage>()
const busy = shallowRef(false)
const error = shallowRef('')
const open = shallowRef(false)
const format = new Intl.NumberFormat('zh-CN')
const kinds = [{ key: 'image', label: '图片' }, { key: 'video', label: '视频' }] as const
let pending: AbortController | undefined

const unit = (value: string) => format.format(BigInt(value))

async function reload() {
  pending?.abort()
  const request = new AbortController()
  pending = request
  busy.value = true
  error.value = ''
  const projectId = props.projectId
  try {
    const result = await api<GenerationUsage>(`/projects/${encodeURIComponent(projectId)}/generation/usage`, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
    })
    if (pending !== request) return
    if (result.projectId !== projectId || props.projectId !== projectId) throw new ApiError(409, '返回的任务用量与当前项目不一致。')
    usage.value = result
  } catch (cause) {
    if (pending === request && !request.signal.aborted) error.value = cause instanceof ApiError ? cause.message : '暂时无法读取生成用量。'
  } finally {
    if (pending === request) {
      pending = undefined
      busy.value = false
    }
  }
}

function toggle(event: Event) {
  open.value = (event.currentTarget as HTMLDetailsElement).open
  if (open.value) void reload()
}

watch(() => props.refreshVersion, () => {
  if (open.value) void reload()
})
onBeforeUnmount(() => pending?.abort())
</script>

<template>
  <details class="generation-usage" @toggle="toggle">
    <summary>生成用量</summary>
    <div class="usage-details" :aria-busy="busy">
      <p v-if="busy && !usage" class="muted" role="status">正在读取用量…</p>
      <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
      <template v-if="usage">
        <p class="muted">账户可用 {{ unit(usage.account.availableUnits) }} 单位 · 账户预留 {{ unit(usage.account.reservedUnits) }} 单位</p>
        <table>
          <caption>当前项目累计</caption>
          <thead><tr><th scope="col">类型</th><th scope="col">任务数</th><th scope="col">预留单位</th><th scope="col">实际单位</th></tr></thead>
          <tbody>
            <tr v-for="kind in kinds" :key="kind.key">
              <th scope="row">{{ kind.label }}</th>
              <td>{{ unit(usage[kind.key].taskCount) }}</td>
              <td>{{ unit(usage[kind.key].reservedUnits) }}</td>
              <td>{{ unit(usage[kind.key].usedUnits) }}</td>
            </tr>
          </tbody>
        </table>
      </template>
      <button type="button" class="button secondary" :disabled="busy" @click="reload">刷新用量</button>
    </div>
  </details>
</template>

<style scoped>
.generation-usage { min-width: 0; padding: 12px 14px; border: 1px solid var(--line); border-radius: 10px; }
.generation-usage summary { cursor: pointer; }
.usage-details { display: grid; gap: 10px; padding-top: 10px; overflow-x: auto; }
.usage-details p { margin: 0; }
.usage-details table { width: 100%; border-collapse: collapse; }
.usage-details caption, .usage-details th, .usage-details td { text-align: left; padding: 6px; }
.usage-details th, .usage-details td { border-bottom: 1px solid var(--line); }
.usage-details .button { justify-self: start; }
</style>
