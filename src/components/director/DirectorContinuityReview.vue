<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, shallowRef } from 'vue'
import { ClipboardCheck, Plus, RefreshCw } from '@lucide/vue'
import type { ShotContinuityReview, ShotManifest, ShotReviewCategory, ShotReviewIssue, ShotReviewSeverity } from '../../../shared/domain.js'
import { ApiError, api, json } from '../../api'

const props = defineProps<{ manifest: ShotManifest; archived: boolean; busy: boolean; candidateId?: string }>()

type IssueDraft = Pick<ShotReviewIssue, 'category' | 'severity' | 'description'>
type SubmittedDraft = IssueDraft & { requestId: string }

const categoryLabels: Record<ShotReviewCategory, string> = {
  identity: '角色身份', costume: '造型', composition: '构图', continuity: '连续性', prop: '道具', other: '其他',
}
const severityLabels: Record<ShotReviewSeverity, string> = { warning: '警告', error: '错误' }
const maxDescription = 1000
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const controller = new AbortController()
const endpoint = `/projects/${encodeURIComponent(props.manifest.projectId)}/shots/${encodeURIComponent(props.manifest.shot.id)}/review`
const review = shallowRef<ShotContinuityReview>()
const operation = shallowRef<'load' | 'write'>()
const error = shallowRef('')
const notice = shallowRef('')
const reloadNeeded = shallowRef(false)
const draft = reactive<IssueDraft>({ category: 'continuity', severity: 'warning', description: '' })
let pendingIssue: SubmittedDraft | undefined

const draftDescription = computed(() => draft.description.trim())
const validDescription = computed(() => draftDescription.value.length > 0 && draftDescription.value.length <= maxDescription
  && !/[\0\uD800-\uDFFF]/u.test(draftDescription.value))
const canWrite = computed(() => review.value && !props.archived && !props.busy && !operation.value && !reloadNeeded.value)
const assetNames = computed(() => new Map(props.manifest.assets.map(asset => [asset.id, asset.name])))

function applyReview(updated: ShotContinuityReview) {
  if (updated.manifestId !== props.manifest.id || updated.shotId !== props.manifest.shot.id || updated.candidateId !== props.candidateId) {
    throw new ApiError(409, '返回的复核记录与当前清单不一致，请重试。')
  }
  review.value = updated
}

async function loadReview() {
  if (operation.value) return
  operation.value = 'load'
  error.value = ''
  try {
    const query = new URLSearchParams({ manifestId: props.manifest.id })
    if (props.candidateId) query.set('candidateId', props.candidateId)
    applyReview(await api<ShotContinuityReview>(`${endpoint}?${query}`, { signal: controller.signal }))
    reloadNeeded.value = false
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof ApiError ? cause.message : '暂时无法加载复核，请重试。'
  } finally {
    operation.value = undefined
  }
}

async function saveIssue(path: string, options: RequestInit): Promise<boolean> {
  operation.value = 'write'
  notice.value = ''
  error.value = ''
  try {
    const updated = await api<ShotContinuityReview>(`${endpoint}/issues${path}`, { ...options, signal: controller.signal })
    applyReview(updated)
    return true
  } catch (cause) {
    if (!controller.signal.aborted) {
      reloadNeeded.value = options.method === 'PATCH' && cause instanceof ApiError && cause.status === 409
      error.value = cause instanceof ApiError ? cause.message : '暂时无法保存复核问题，请重试。'
    }
    return false
  } finally {
    operation.value = undefined
  }
}

async function addIssue() {
  if (!canWrite.value || !validDescription.value) return
  const { category, severity } = draft
  const description = draftDescription.value
  const previous = pendingIssue
  const requestId = previous?.category === category && previous.severity === severity && previous.description === description
    ? previous.requestId : crypto.randomUUID()
  pendingIssue = { requestId, category, severity, description }
  if (await saveIssue('', json('POST', { manifestId: props.manifest.id, candidateId: props.candidateId, ...pendingIssue }))) {
    pendingIssue = undefined
    draft.description = ''
    notice.value = '已记录问题。'
  }
}

async function changeIssueStatus(issue: ShotReviewIssue) {
  if (!canWrite.value) return
  const status = issue.status === 'open' ? 'resolved' : 'open'
  if (await saveIssue(`/${encodeURIComponent(issue.id)}`, json('PATCH', {
    status, expectedRevision: issue.revision, candidateId: props.candidateId,
  }))) {
    notice.value = status === 'resolved' ? '已标记为解决。' : '已重新打开问题。'
  }
}

onMounted(loadReview)
onBeforeUnmount(() => controller.abort())
</script>

<template>
  <section class="continuity-review" :aria-label="candidateId ? '候选复核' : '镜头连续性复核'" :aria-busy="Boolean(operation)">
    <h3><ClipboardCheck :size="16" aria-hidden="true" /> {{ candidateId ? '候选复核' : '镜头连续性复核' }}</h3>
    <p v-if="operation === 'load'" class="review-help" role="status">正在加载复核…</p>
    <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
    <button v-if="reloadNeeded || (!review && error)" type="button" class="button secondary" :disabled="Boolean(operation)" @click="loadReview">
      <RefreshCw :size="15" aria-hidden="true" /> 重新加载复核
    </button>

    <template v-if="review">
      <div class="review-group">
        <h4>规则检查</h4>
        <p class="review-help">检查此清单固定的镜头、剧情状态和资产信息。</p>
        <ul v-if="review.rules.length" class="review-list">
          <li v-for="(rule, index) in review.rules" :key="`${rule.code}:${rule.assetId ?? ''}:${index}`" class="review-item">
            <div class="review-meta">
              <strong class="review-severity" :class="`is-${rule.severity}`">{{ severityLabels[rule.severity] }}</strong>
              <span v-if="rule.assetId && assetNames.has(rule.assetId)">{{ assetNames.get(rule.assetId) }}</span>
            </div>
            <p>{{ rule.message }}</p>
          </li>
        </ul>
        <p v-else class="review-help">当前清单未发现规则问题。</p>
      </div>

      <div class="review-group">
        <h4>人工问题</h4>
        <ul v-if="review.issues.length" class="review-list">
          <li v-for="issue in review.issues" :key="issue.id" class="review-item">
            <div class="review-meta">
              <strong class="review-severity" :class="`is-${issue.severity}`">{{ severityLabels[issue.severity] }}</strong>
              <span>{{ categoryLabels[issue.category] }}</span>
              <span>{{ issue.status === 'open' ? '待解决' : '已解决' }}</span>
              <span v-if="!candidateId && issue.candidateId" :title="issue.candidateId">候选 {{ issue.candidateId.slice(0, 8) }}</span>
            </div>
            <p>{{ issue.description }}</p>
            <div class="review-meta">
              <time :datetime="issue.createdAt">记录于 {{ dateFormat.format(new Date(issue.createdAt)) }}</time>
              <time v-if="issue.resolvedAt" :datetime="issue.resolvedAt">解决于 {{ dateFormat.format(new Date(issue.resolvedAt)) }}</time>
            </div>
            <button v-if="!archived" type="button" class="button secondary issue-action" :disabled="!canWrite" @click="changeIssueStatus(issue)">
              {{ issue.status === 'open' ? '标记已解决' : '重新打开' }}
            </button>
          </li>
        </ul>
        <p v-else class="review-help">此清单还没有人工问题记录。</p>

        <p v-if="archived" class="review-help">归档镜头可以查看既有复核记录。</p>
        <form v-else @submit.prevent="addIssue">
          <fieldset class="issue-fields" :disabled="!canWrite">
            <div class="issue-options">
              <label>问题分类
                <select v-model="draft.category">
                  <option v-for="(label, value) in categoryLabels" :key="value" :value="value">{{ label }}</option>
                </select>
              </label>
              <label>严重程度
                <select v-model="draft.severity">
                  <option v-for="(label, value) in severityLabels" :key="value" :value="value">{{ label }}</option>
                </select>
              </label>
            </div>
            <label>问题描述
              <textarea v-model="draft.description" rows="3" :maxlength="maxDescription" required />
            </label>
            <button type="submit" class="button secondary" :disabled="!validDescription">
              <Plus :size="15" aria-hidden="true" /> 记录问题
            </button>
          </fieldset>
        </form>
      </div>
      <p v-if="operation === 'write' || notice" class="review-help" role="status">{{ operation === 'write' ? '正在保存复核…' : notice }}</p>
    </template>
  </section>
</template>

<style scoped>
.continuity-review { display: grid; gap: 11px; padding-top: 12px; border-top: 1px solid var(--line); }
.continuity-review h3 { display: flex; align-items: center; gap: 7px; margin: 0; font-size: 14px; }
.continuity-review h3 svg { flex: none; color: var(--accent); }
.review-group, .issue-fields, .review-list { display: grid; gap: 8px; }
.review-group h4 { margin: 0; font-size: 13px; }
.review-help { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.5; }
.review-list { list-style: none; margin: 0; padding: 0; }
.review-item { display: grid; gap: 6px; padding: 9px; border: 1px solid var(--line); border-radius: 8px; min-width: 0; }
.review-item p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; }
.review-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; color: var(--muted); font-size: 11px; }
.review-severity.is-warning { color: #e7b765; }
.review-severity.is-error { color: #ffd2da; }
.issue-action { justify-self: start; min-height: 31px; padding: 5px 8px; font-size: 12px; }
.issue-fields { min-width: 0; margin: 0; padding: 0; border: 0; }
.issue-fields label { min-width: 0; gap: 5px; font-size: 12px; }
.issue-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
</style>
