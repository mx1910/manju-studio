<script setup lang="ts">
import { ArrowRight, Clapperboard, Film, Layers3, NotebookPen } from '@lucide/vue'
import { shallowRef } from 'vue'
import type { Credentials } from '../useWorkspace'

defineProps<{ busy: boolean; error: string }>()
const emit = defineEmits<{ submit: [mode: 'login' | 'register', credentials: Credentials]; clearError: [] }>()
const mode = shallowRef<'login' | 'register'>('login')
const email = shallowRef('')
const displayName = shallowRef('')
const password = shallowRef('')

function choose(next: typeof mode.value) {
  mode.value = next
  password.value = ''
  emit('clearError')
}

function submit() {
  emit('submit', mode.value, {
    email: email.value.trim(),
    password: password.value,
    ...(mode.value === 'register' ? { displayName: displayName.value.trim() } : {}),
  })
}
</script>

<template>
  <main class="entry">
    <section class="entry-art" aria-labelledby="intro-title">
      <div class="entry-brand"><span class="brand-mark"><Clapperboard :size="19" /></span> 片场<span class="brand-divider"></span>漫剧工作台</div>
      <div class="artwork" aria-hidden="true">
        <div class="frame frame-back"></div>
        <div class="frame frame-front"><i class="moon"></i><i class="ridge rear"></i><i class="ridge front"></i><i class="frame-guides"></i></div>
      </div>
      <div class="entry-copy">
        <h1 id="intro-title">从灵感到分镜<span>。</span></h1>
        <p>带着一句话或一份剧本进来，把角色、场景和镜头组织成自己的漫剧。</p>
        <div class="entry-stages">
          <span><NotebookPen :size="15" /> 智能编剧</span>
          <span><Layers3 :size="15" /> 资产工作室</span>
          <span><Film :size="15" /> 导演工作室</span>
        </div>
      </div>
    </section>
    <section class="entry-form" aria-labelledby="entry-title">
      <div class="auth-card">
        <h2 id="entry-title">{{ mode === 'login' ? '登录片场' : '创建片场账号' }}</h2>
        <p class="muted">{{ mode === 'login' ? '打开你的私人创作工作台。' : '注册后即可创建并保存你的作品。' }}</p>
        <div class="auth-switch" aria-label="账号操作">
          <button type="button" :aria-pressed="mode === 'login'" :disabled="busy" @click="choose('login')">登录</button>
          <button type="button" :aria-pressed="mode === 'register'" :disabled="busy" @click="choose('register')">注册</button>
        </div>
        <form @submit.prevent="submit">
          <label v-if="mode === 'register'">昵称<input v-model="displayName" type="text" autocomplete="nickname" maxlength="50" required placeholder="工作台内显示的名字"></label>
          <label>邮箱<input v-model="email" type="email" autocomplete="username" maxlength="254" required placeholder="name@example.com"></label>
          <label>密码<input v-model="password" type="password" :autocomplete="mode === 'register' ? 'new-password' : 'current-password'" :minlength="mode === 'register' ? 8 : 1" maxlength="128" required :placeholder="mode === 'register' ? '至少 8 个字符' : '输入密码'"></label>
          <p v-if="error" class="feedback error" role="alert">{{ error }}</p>
          <button class="button primary enter" type="submit" :disabled="busy">
            {{ busy ? '正在处理…' : mode === 'login' ? '进入工作台' : '创建账号' }} <ArrowRight :size="18" />
          </button>
        </form>
      </div>
    </section>
  </main>
</template>

<style scoped>
.entry{min-height:100dvh;display:grid;grid-template-columns:minmax(0,1.13fr) minmax(0,1fr)}
.entry-art{position:relative;isolation:isolate;min-height:680px;display:flex;flex-direction:column;justify-content:space-between;padding:clamp(28px,5.1vw,76px);overflow:hidden;background:radial-gradient(ellipse at 46% 28%,#2f263d 0%,#1b1827 51%,#151520 85%);border-right:1px solid var(--line)}
.entry-brand{display:flex;gap:13px;align-items:center;font-size:15px;font-weight:650;color:#ece8f8}
.brand-divider{width:1px;height:17px;background:#6d637b}
.entry-copy{position:relative;z-index:1;max-width:560px}
.entry-copy h1{font-family:Georgia,"Songti SC","SimSun",serif;font-size:clamp(34px,5vw,80px);letter-spacing:-.06em;line-height:1.12;margin:0;font-weight:700}
.entry-copy h1 span{color:var(--accent)}
.entry-copy p{font-size:clamp(14px,1.45vw,18px);max-width:390px;color:#c2bdcf;margin:20px 0 27px;line-height:1.85}
.entry-stages{display:flex;flex-wrap:wrap;gap:12px 24px;color:#b8aad4;font-size:13px}
.entry-stages span{display:inline-flex;gap:7px;align-items:center}
.artwork{position:absolute;top:36%;left:49%;width:min(75%,630px);aspect-ratio:1.9;transform:translate(-50%,-35%);z-index:-1}
.frame{position:absolute;width:100%;height:100%;border:1px solid #a692b266;border-radius:9px}
.frame-back{transform:rotate(10deg) translate(7%,-10%);background:#50395336}
.frame-front{transform:rotate(-6deg);overflow:hidden;background:radial-gradient(ellipse at 63% 43%,#c29397 0%,#775980 43%,#383653 78%);box-shadow:0 22px 90px #0f0d1c88}
.moon{position:absolute;width:26%;aspect-ratio:1;left:49%;top:11%;border-radius:50%;background:radial-gradient(circle at 40% 35%,#f4d6b5 20%,#e5b9b9 70%);box-shadow:0 0 55px #e8b8be70}
.ridge{position:absolute;inset:0;background:#433654;clip-path:polygon(0 57%,13% 49%,24% 54%,42% 32%,48% 47%,56% 48%,68% 62%,83% 40%,100% 47%,100% 100%,0 100%)}
.ridge.front{background:linear-gradient(170deg,#333046,#1b1c32);clip-path:polygon(0 74%,13% 57%,23% 63%,34% 53%,49% 69%,61% 58%,70% 59%,82% 72%,100% 65%,100% 100%,0 100%)}
.frame-guides{position:absolute;inset:10%;border:1px solid #fff4;opacity:.65}
.frame-guides::before,.frame-guides::after{content:"";position:absolute;inset:0 33.33%;border-inline:1px solid #fff3}
.frame-guides::after{inset:33.33% 0;border-inline:0;border-block:1px solid #fff3}
.entry-form{display:grid;place-items:center;padding:36px clamp(22px,5vw,70px)}
.auth-card{width:min(100%,385px)}
.auth-card h2{font-size:clamp(26px,3vw,38px);margin:0}
.auth-card > p{margin:10px 0 26px}
.auth-switch{display:grid;grid-template-columns:1fr 1fr;gap:3px;padding:4px;border:1px solid var(--line);background:#151620;border-radius:10px;margin-bottom:24px}
.auth-switch button{background:transparent;color:var(--muted);border:0;border-radius:7px;padding:8px;cursor:pointer}
.auth-switch button[aria-pressed="true"]{background:#282738;color:var(--ink)}
.auth-card form{display:grid;gap:17px}
.enter{width:100%;justify-content:space-between;min-height:46px;margin-top:4px}
@media(max-width:800px){
  .entry{grid-template-columns:1fr}
  .entry-art{min-height:315px;padding:25px;border-right:0;border-bottom:1px solid var(--line)}
  .artwork{top:40%;left:74%;width:min(52%,330px);opacity:.58}
  .entry-copy p{margin:12px 0 14px}
}
@media(max-width:460px){
  .entry-stages{gap:8px 14px;font-size:11px}
  .entry-art{min-height:286px}
  .entry-form{padding-top:27px}
}
</style>
