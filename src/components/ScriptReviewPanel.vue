<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { GitCompareArrows, ListChecks } from '@lucide/vue'
import type { ScriptSuggestion, ScriptVersion } from '../../shared/domain'
import { compareScriptLines } from '../scriptDiff'

const props = defineProps<{ version: ScriptVersion; versions: ScriptVersion[]; sourceText: string; busy: boolean }>()
const emit = defineEmits<{
  generate: [versionId: string]
  decide: [input: { versionId: string; suggestionId: string; decision: 'accepted' | 'rejected' }]
  selectVersion: [versionId: string]
}>()

const typeLabels: Record<ScriptSuggestion['type'], string> = { action: '动作', dialogue: '对白', format: '格式' }
const statusLabels: Record<ScriptSuggestion['status'], string> = { pending: '待审阅', accepted: '已采用', rejected: '已拒绝' }
const options = computed(() => props.versions.map(({ id, text }, index) => ({ id, text, label: `V${index + 1}` })))
const availableDrafts = computed(() => new Set(props.versions.map(version => version.id)))
const comparisonOpen = shallowRef(false)
const compareId = shallowRef(props.version.baseVersionId && availableDrafts.value.has(props.version.baseVersionId)
  ? props.version.baseVersionId : 'source')
const currentLabel = computed(() => options.value.find(option => option.id === props.version.id)?.label ?? '当前版本')
const baseline = computed(() => options.value.find(option => option.id === compareId.value)
  ?? { text: props.sourceText, label: '原始输入' })
const diff = computed(() => comparisonOpen.value ? compareScriptLines(baseline.value.text, props.version.text) : undefined)

function decide(suggestion: ScriptSuggestion, decision: 'accepted' | 'rejected') {
  if (props.busy || suggestion.status !== 'pending') return
  emit('decide', { versionId: props.version.id, suggestionId: suggestion.id, decision })
}

function toggleComparison(event: Event) {
  comparisonOpen.value = (event.currentTarget as HTMLDetailsElement).open
}
</script>

<template>
  <section class="review-panel" aria-labelledby="script-review-title">
    <div class="review-heading">
      <h2 id="script-review-title"><ListChecks :size="18" aria-hidden="true" /> 优化建议</h2>
      <button v-if="version.suggestions === undefined" class="button secondary" type="button" :disabled="busy" @click="emit('generate', version.id)">
        生成优化建议
      </button>
      <span v-else-if="version.suggestions.length" class="muted">{{ version.suggestions.length }} 条建议</span>
    </div>
    <p v-if="version.suggestions?.length === 0" class="muted review-empty">这一版暂时没有优化建议。</p>
    <p v-if="version.suggestions?.some(suggestion => suggestion.status === 'pending')" class="muted review-empty">
      每次采用一条建议，都会从当前版本另存一份草稿。
    </p>
    <ul v-if="version.suggestions?.length" class="suggestion-list">
      <li v-for="suggestion in version.suggestions" :key="suggestion.id" class="suggestion">
        <div class="review-heading">
          <h3>{{ typeLabels[suggestion.type] }}</h3>
          <span :class="suggestion.status === 'accepted' ? 'status-accepted' : 'muted'">{{ statusLabels[suggestion.status] }}</span>
        </div>
        <dl class="suggestion-content">
          <div><dt>原文</dt><dd><pre>{{ suggestion.excerpt || '插入点' }}</pre></dd></div>
          <div><dt>建议改写</dt><dd><pre>{{ suggestion.replacement || '删除该片段' }}</pre></dd></div>
          <div><dt>原因</dt><dd>{{ suggestion.reason }}</dd></div>
          <div><dt>影响</dt><dd>{{ suggestion.impact }}</dd></div>
        </dl>
        <div class="review-actions">
          <button v-if="suggestion.draftVersionId && availableDrafts.has(suggestion.draftVersionId)" class="button secondary" type="button"
            :disabled="busy" @click="emit('selectVersion', suggestion.draftVersionId)">查看草稿</button>
          <button class="button secondary" type="button" :disabled="busy || suggestion.status !== 'pending'" @click="decide(suggestion, 'rejected')">拒绝</button>
          <button class="button primary" type="button" :disabled="busy || suggestion.status !== 'pending'" @click="decide(suggestion, 'accepted')">采用为草稿</button>
        </div>
      </li>
    </ul>
    <details class="version-comparison" @toggle="toggleComparison">
      <summary><span><GitCompareArrows :size="16" aria-hidden="true" /> 版本对比</span></summary>
      <div v-if="diff" class="version-comparison-body">
        <label class="comparison-baseline" for="script-comparison-baseline">
          对照版本
          <select id="script-comparison-baseline" v-model="compareId">
            <option value="source">原始输入</option>
            <template v-for="option in options" :key="option.id">
              <option v-if="option.id !== version.id" :value="option.id">{{ option.label }}</option>
            </template>
          </select>
        </label>
        <p v-if="!diff.before.total && !diff.after.total" class="muted review-empty">两个版本的文字相同。</p>
        <template v-else>
          <p v-if="diff.rangeOnly" class="muted review-empty">改动范围较大，以下按首尾相同内容划分变动区间。</p>
          <div class="comparison-columns">
            <section class="diff-side" aria-label="对照内容">
              <h3>{{ baseline.label }} · {{ diff.rangeOnly ? '原区间' : '删改行' }}</h3>
              <p v-if="!diff.before.total" class="muted review-empty">无删改行。</p>
              <ol v-else class="diff-lines">
                <li v-for="line in diff.before.lines" :key="line.number" class="diff-line diff-before">
                  <span>{{ line.number }}</span><code>{{ line.text }}</code>
                </li>
              </ol>
              <p v-if="diff.before.total > diff.before.lines.length" class="muted review-empty">已显示前 {{ diff.before.lines.length }} 行，共 {{ diff.before.total }} 行。</p>
            </section>
            <section class="diff-side" aria-label="当前版本内容">
              <h3>{{ currentLabel }} · {{ diff.rangeOnly ? '新区间' : '新增及改写行' }}</h3>
              <p v-if="!diff.after.total" class="muted review-empty">无新增或改写行。</p>
              <ol v-else class="diff-lines">
                <li v-for="line in diff.after.lines" :key="line.number" class="diff-line diff-after">
                  <span>{{ line.number }}</span><code>{{ line.text }}</code>
                </li>
              </ol>
              <p v-if="diff.after.total > diff.after.lines.length" class="muted review-empty">已显示前 {{ diff.after.lines.length }} 行，共 {{ diff.after.total }} 行。</p>
            </section>
          </div>
        </template>
      </div>
    </details>
  </section>
</template>

<style scoped>
.review-panel {
  display: grid;
  gap: 14px;
  min-width: 0;
  padding: 24px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--panel);
}
.review-heading, .review-actions { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.review-heading h2, .version-comparison summary span { display: inline-flex; align-items: center; gap: 8px; }
.review-heading h2, .review-heading h3, .diff-side h3 { margin: 0; }
.review-heading h2 svg, .version-comparison summary svg { color: var(--accent); flex-shrink: 0; }
.review-heading h3, .diff-side h3 { font-size: 1rem; }
.review-actions { justify-content: flex-end; }
.review-empty { margin: 0; }
.status-accepted { color: #8cddb3; }
.suggestion-list, .diff-lines { display: grid; gap: 8px; list-style: none; padding: 0; margin: 0; }
.suggestion, .diff-side { padding: 12px; border: 1px solid var(--line); border-radius: 8px; }
.suggestion-content, .comparison-columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.suggestion-content dt { color: var(--muted); font-size: .85rem; margin-bottom: 3px; }
.suggestion-content dd { margin: 0; overflow-wrap: anywhere; }
.suggestion-content pre, .diff-line code { margin: 0; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.suggestion-content pre { padding: 8px 10px; border-radius: 6px; background: var(--shell); }
.version-comparison { border-top: 1px solid var(--line); padding-top: 12px; }
.version-comparison summary { cursor: pointer; }
.version-comparison summary span { vertical-align: middle; }
.version-comparison-body, .diff-side { display: grid; gap: 9px; align-content: start; }
.version-comparison-body { margin-top: 10px; }
.comparison-baseline { width: min(100%, 230px); }
.diff-lines { gap: 3px; max-height: 290px; overflow: auto; }
.diff-line { display: grid; grid-template-columns: 4ch minmax(0, 1fr); gap: 9px; padding: 5px 8px; border-radius: 4px; }
.diff-line span { color: var(--muted); font-variant-numeric: tabular-nums; text-align: right; }
.diff-before { background: #38242e; }
.diff-after { background: #202d2e; }
@media (max-width: 760px) {
  .review-panel { padding: 16px; }
  .suggestion-content, .comparison-columns { grid-template-columns: minmax(0, 1fr); }
}
</style>
