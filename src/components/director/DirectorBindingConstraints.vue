<script setup lang="ts">
import { computed } from 'vue'
import type { ShotBindingConstraints } from '../../../shared/domain.js'

const props = defineProps<{
  kind: ShotBindingConstraints['kind']
  characters: { id: string; name: string }[]
  disabled?: boolean
  readOnly?: boolean
}>()
const model = defineModel<ShotBindingConstraints>()

const positions = { left: '左侧', center: '中央', right: '右侧' }
const depths = { foreground: '前景', midground: '中景', background: '后景' }
const facings = { camera: '朝向镜头', left: '朝左', right: '朝右', away: '背向镜头' }
const sizes = { small: '较小', medium: '适中', large: '较大' }

const constraints = computed<ShotBindingConstraints>(() => {
  if (model.value?.kind === props.kind) return model.value
  return props.kind === 'character' ? { kind: 'character' } : { kind: 'prop' }
})
const summary = computed(() => {
  const value = constraints.value
  const rows: { label: string; text?: string }[] = [
    { label: '位置', text: value.position && positions[value.position] },
  ]
  if (value.kind === 'character') {
    rows.push(
      { label: '景深位置', text: value.depth && depths[value.depth] },
      { label: '朝向', text: value.facing && facings[value.facing] },
      { label: '画面占比', text: value.size && sizes[value.size] },
      { label: '动作', text: value.action },
    )
  } else {
    rows.push(
      { label: '持有角色', text: props.characters.find(character => character.id === value.holderCharacterId)?.name },
      { label: '状态', text: value.state },
    )
  }
  return rows.filter(row => row.text?.trim())
})

function readOption<T extends string>(labels: Record<T, string>, event: Event): T | undefined {
  const value = (event.currentTarget as HTMLSelectElement).value
  return Object.hasOwn(labels, value) ? value as T : undefined
}

function setPosition(event: Event) {
  if (props.disabled || props.readOnly) return
  model.value = { ...constraints.value, position: readOption(positions, event) }
}

function updateCharacter(fields: Partial<Extract<ShotBindingConstraints, { kind: 'character' }>>) {
  if (props.disabled || props.readOnly || constraints.value.kind !== 'character') return
  model.value = { ...constraints.value, ...fields }
}

function updateProp(fields: Partial<Extract<ShotBindingConstraints, { kind: 'prop' }>>) {
  if (props.disabled || props.readOnly || constraints.value.kind !== 'prop') return
  model.value = { ...constraints.value, ...fields }
}

function setHolder(event: Event) {
  const value = (event.currentTarget as HTMLSelectElement).value
  updateProp({ holderCharacterId: props.characters.find(character => character.id === value)?.id })
}

function readText(event: Event) {
  return (event.currentTarget as HTMLTextAreaElement).value
}
</script>

<template>
  <dl v-if="readOnly && summary.length" class="constraint-summary" aria-label="画面约束">
    <div v-for="{ label, text } in summary" :key="label">
      <dt>{{ label }}</dt><dd>{{ text }}</dd>
    </div>
  </dl>
  <details v-else-if="!readOnly" class="constraint-editor">
    <summary>画面约束<small v-if="summary.length" class="muted">已设置 {{ summary.length }} 项</small></summary>
    <fieldset class="constraint-fields" :disabled="disabled">
      <label>位置
        <select :value="constraints.position ?? ''" @change="setPosition">
          <option value="">未设置</option>
          <option v-for="(label, key) in positions" :key="key" :value="key">{{ label }}</option>
        </select>
      </label>
      <template v-if="constraints.kind === 'character'">
        <label>景深位置
          <select :value="constraints.depth ?? ''" @change="updateCharacter({ depth: readOption(depths, $event) })">
            <option value="">未设置</option>
            <option v-for="(label, key) in depths" :key="key" :value="key">{{ label }}</option>
          </select>
        </label>
        <label>朝向
          <select :value="constraints.facing ?? ''" @change="updateCharacter({ facing: readOption(facings, $event) })">
            <option value="">未设置</option>
            <option v-for="(label, key) in facings" :key="key" :value="key">{{ label }}</option>
          </select>
        </label>
        <label>画面占比
          <select :value="constraints.size ?? ''" @change="updateCharacter({ size: readOption(sizes, $event) })">
            <option value="">未设置</option>
            <option v-for="(label, key) in sizes" :key="key" :value="key">{{ label }}</option>
          </select>
        </label>
        <label class="constraint-text">动作
          <textarea :value="constraints.action ?? ''" maxlength="500" rows="2" @input="updateCharacter({ action: readText($event) })" />
        </label>
      </template>
      <template v-else>
        <label>持有角色
          <select :value="constraints.holderCharacterId ?? ''" @change="setHolder">
            <option value="">未指定</option>
            <option v-for="character in characters" :key="character.id" :value="character.id">{{ character.name }}</option>
          </select>
        </label>
        <label class="constraint-text">状态
          <textarea :value="constraints.state ?? ''" maxlength="500" rows="2" @input="updateProp({ state: readText($event) })" />
        </label>
      </template>
    </fieldset>
  </details>
</template>

<style scoped>
.constraint-editor { border-top: 1px solid var(--line); padding-top: 8px; font-size: .85rem; }
.constraint-editor summary { cursor: pointer; }
.constraint-editor small { margin-left: 7px; }
.constraint-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; min-width: 0; border: 0; margin: 8px 0 0; padding: 0; }
.constraint-fields label { gap: 4px; min-width: 0; }
.constraint-text { grid-column: 1 / -1; }
.constraint-summary { display: grid; gap: 5px; margin: 6px 0 0; font-size: .87rem; }
.constraint-summary > div { display: grid; grid-template-columns: 5em minmax(0, 1fr); gap: 6px; }
.constraint-summary dt { color: var(--muted); }
.constraint-summary dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 540px) {
  .constraint-fields { grid-template-columns: minmax(0, 1fr); }
}
</style>
