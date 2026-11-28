<script setup lang="ts">
import { ArrowUpRight, CloudMoon, HeartHandshake, Sparkles } from '@lucide/vue'

defineProps<{ busy: boolean }>()
const emit = defineEmits<{ use: [seed: string] }>()
const presets = [
  {
    title: '城市悬疑',
    icon: CloudMoon,
    seed: '雨夜，修表师接到一只停在明天凌晨三点的旧表。用送表、验表、追踪三个场景推进故事，结尾揭示旧表的主人。',
  },
  {
    title: '日常治愈',
    icon: HeartHandshake,
    seed: '社区洗衣店打烊前，一个小孩来认领一只总在柜台等人的猫。用日常动作和少量台词交代两人的关系，把重逢留到结尾。',
  },
  {
    title: '奇幻公路',
    icon: Sparkles,
    seed: '一名送货员必须在天亮前把装着一片夜空的玻璃罐送到海边。每经过一站，罐中的星星就少一颗，给主角安排一次决定路线的选择。',
  },
]
</script>

<template>
  <ul class="preset-list" aria-label="创作模板">
    <li v-for="preset in presets" :key="preset.title" class="preset-card">
      <span class="preset-icon"><component :is="preset.icon" :size="21" :stroke-width="1.6" aria-hidden="true" /></span>
      <h2>{{ preset.title }}</h2>
      <p>{{ preset.seed }}</p>
      <button type="button" class="button secondary" :disabled="busy" :aria-label="`使用${preset.title}模板`" @click="emit('use', preset.seed)">
        使用模板 <ArrowUpRight :size="15" aria-hidden="true" />
      </button>
    </li>
  </ul>
</template>

<style scoped>
.preset-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 12px; padding: 0; margin: 0; list-style: none; }
.preset-card {
  display: grid;
  grid-template-rows: auto auto 1fr auto;
  justify-items: start;
  gap: 10px;
  padding: 18px;
  border: 1px solid var(--line);
  border-top: 2px solid #5f507e;
  border-radius: 8px;
  background: var(--panel);
}
.preset-icon { color: var(--accent); }
.preset-card h2 { font-size: 19px; margin: 0; }
.preset-card p { margin: 0 0 4px; color: var(--muted); line-height: 1.65; }
</style>
