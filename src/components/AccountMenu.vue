<script setup lang="ts">
import { ChevronDown, LogOut, Settings } from '@lucide/vue'
import { computed, onBeforeUnmount, onMounted, shallowRef, useId, useTemplateRef } from 'vue'

const props = defineProps<{ displayName: string; busy: boolean; modelSettings: boolean; settingsActive: boolean }>()
const emit = defineEmits<{ settings: []; signOut: [] }>()
const menuId = useId()
const open = shallowRef(false)
const account = useTemplateRef('account')
const trigger = useTemplateRef('trigger')
const initial = computed(() => Array.from(props.displayName)[0] || '片')

function closeOnOutside(event: PointerEvent) {
  if (account.value && !event.composedPath().includes(account.value)) open.value = false
}

function escape() {
  if (!open.value) return
  open.value = false
  trigger.value?.focus()
}

function select(action: 'settings' | 'signOut') {
  open.value = false
  trigger.value?.focus()
  if (action === 'settings') emit('settings')
  else emit('signOut')
}

onMounted(() => document.addEventListener('pointerdown', closeOnOutside))
onBeforeUnmount(() => document.removeEventListener('pointerdown', closeOnOutside))
</script>

<template>
  <div ref="account" class="sidebar-account" @keydown.esc.stop="escape">
    <button ref="trigger" class="account-trigger" type="button" :aria-expanded="open" :aria-controls="menuId"
      :aria-label="`${displayName}，账号菜单`" :title="displayName" :disabled="busy" @click="open = !open">
      <span class="account-avatar" aria-hidden="true">{{ initial }}</span>
      <span class="account-name">{{ displayName }}</span>
      <ChevronDown :size="15" aria-hidden="true" />
    </button>
    <div v-show="open" :id="menuId" class="account-options" role="group" aria-label="账号选项">
      <button v-if="modelSettings" type="button" :aria-current="settingsActive ? 'page' : undefined" :disabled="busy"
        @click="select('settings')"><Settings :size="16" aria-hidden="true" /> 模型设置</button>
      <button type="button" :disabled="busy" @click="select('signOut')"><LogOut :size="16" aria-hidden="true" /> 退出登录</button>
    </div>
  </div>
</template>

<style scoped>
.sidebar-account { position: relative; z-index: 4; min-width: 0; margin-top: auto; padding-top: 10px; border-top: 1px solid var(--line); }
.account-trigger, .account-options button { display: flex; align-items: center; gap: 9px; min-height: 40px; color: var(--ink); border: 1px solid transparent; border-radius: 8px; background: transparent; cursor: pointer; }
.account-trigger { width: 100%; padding: 5px; text-align: start; }
.account-trigger:hover:not(:disabled), .account-trigger[aria-expanded='true'], .account-options button:hover:not(:disabled) { background: #242332; border-color: #423956; }
.account-avatar { width: 31px; height: 31px; display: grid; flex: none; place-items: center; border-radius: 50%; background: #352b48; color: #e4d6ff; font-size: 12px; }
.account-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.account-trigger > svg { flex: none; color: var(--muted); }
.account-trigger[aria-expanded='true'] > svg { transform: rotate(180deg); }
.account-options { position: absolute; inset-inline-start: 0; bottom: calc(100% + 5px); display: grid; min-width: 150px; gap: 2px; padding: 5px; border: 1px solid #41384f; border-radius: 9px; background: #191923; box-shadow: 0 9px 20px #07060c75; }
.account-options button { padding: 7px 9px; text-align: start; white-space: nowrap; }
.account-options button[aria-current] { color: #e3d8ff; background: #2a243c; }
@media (max-width: 820px) {
  .sidebar-account { grid-column: 2; grid-row: 1; justify-self: end; align-self: center; max-width: 100%; margin: 0; padding: 0; border: 0; }
  .account-options { inset-inline: auto 0; bottom: auto; top: calc(100% + 5px); min-width: 155px; }
}
</style>
