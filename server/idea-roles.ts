import { createHash } from 'node:crypto'
import { z } from 'zod'
import { HttpError } from './http.ts'
import { classifyScriptLine, parseScenes, parseSceneSegments } from './script.ts'

const stages = ['beginning', 'development', 'climax', 'resolution'] as const
const stageNames = ['开端', '发展', '高潮', '结局'] as const
const stageLocations = [0, 1, 1, 2] as const
const shotDurations = [[6, 6], [7, 7], [7, 8, 8], [5, 6]] as const
const validText = (text: string) => !!text.trim() && !/[\0\uD800-\uDFFF]/u.test(text)
const singleLine = z.string().min(1).max(80).refine((text) => validText(text) && !/[\r\n]/u.test(text))
const speaker = z.string().regex(/^[\p{L}][\p{L}\p{N}·]{0,23}$/u)
const beatSchema = <Stage extends typeof stages[number]>(stage: Stage) => z.strictObject({
  stage: z.literal(stage),
  location: singleLine,
  action: z.string().min(1).max(1200).refine(validText),
})

export const ideaPlanSchema = z.strictObject({
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  premise: z.string().max(8000).refine(validText),
  title: singleLine,
  direction: z.string().min(1).max(400).refine(validText),
  characters: z.array(speaker).min(1).max(3).refine((people) => new Set(people).size === people.length),
  beats: z.tuple([beatSchema('beginning'), beatSchema('development'), beatSchema('climax'), beatSchema('resolution')]),
})

export type IdeaPlan = z.infer<typeof ideaPlanSchema>

type ActLines<Line> = [readonly Line[], readonly Line[], readonly Line[], readonly Line[]]
type DialogueLine = readonly [role: 'lead' | 'partner', text: string]

interface StoryDirection {
  title: string
  direction: string
  partner: string
  locations: [string, string, string]
  actions: ActLines<string>
  dialogue: ActLines<DialogueLine>
}

const craneStory: StoryDirection = {
  title: '末班车后的纸鹤',
  direction: '用纸鹤上的名字引出疑问，让主角从寻找留信人，走到主动回应一封迟到的邀请。',
  partner: '站务员',
  locations: ['地铁站台', '地铁站值班窗口', '地铁站出口'],
  actions: [
    ['隧道里的车灯消失。{主角}在长椅下拾起一只纸鹤。', '{主角}翻起纸鹤的翅膀，看到自己的名字和一枚红色箭头。'],
    ['{主角}循着红箭头来到值班窗口。{同伴}正把一袋失物交接给下一班。', '{同伴}翻出一张旧照片。照片里，同一张长椅空着，椅背上贴着另一枚红箭头。'],
    ['{主角}把照片和纸鹤并排，发现箭头都指向今天的日期。', '纸鹤完全展开后露出短短一行字，有人约{主角}今晚在出口见面。', '{同伴}拿起关门钥匙。{主角}原本要把纸鹤放回失物袋，停了一下，把照片也带走。'],
    ['{主角}抵达出口。{同伴}换下制服，带来照片的另一半，边缘和旧照片完全吻合。', '两人拼齐照片，里面是他们最后一次道别的长椅。{主角}把纸鹤递给{同伴}，两人重新约了见面的时间。'],
  ],
  dialogue: [
    [['lead', '车走了，谁把它落在这儿？'], ['lead', '这上面怎么有我的名字？']],
    [['lead', '能帮我看看这个箭头吗？'], ['partner', '你把这张旧照片也看看。']],
    [['lead', '原来约的是今天。'], ['partner', '离关门还有一分钟。']],
    [['lead', '原来纸鹤是你留下的。'], ['partner', '明天见。这回我会早点到。']],
  ],
}

const watchStory: StoryDirection = {
  title: '停在四点十七分',
  direction: '从一只停走的旧表进入记忆。高潮是选择如何把私人记忆交还给失主。',
  partner: '失主',
  locations: ['修表台', '修表店后间', '修表店柜台'],
  actions: [
    ['{同伴}把一只停走的旧表推过玻璃台面。{主角}记下四点十七分。', '{主角}装回松动的齿轮，听到旧表响了一下，眼前短暂闪过雨中的蓝伞。'],
    ['{主角}回到后间，在纸上画下蓝伞和一只两人共用的杯子。', '{同伴}认出画里的杯子，拿出一张旧合照。照片背面也写着四点十七分。'],
    ['{主角}让指针回到停下的位置。蓝伞下面的人把那只杯子推向画外。', '{主角}听见一句只属于失主的称呼，抬眼见{同伴}正把照片紧紧按在胸口。', '{主角}停下解释，把纸笔推给{同伴}，留出由对方自己讲述的时间。'],
    ['{同伴}把合照压在表盒底，拿起重新走动的旧表。', '{主角}收起画纸。两人听着清晰的滴答声，手在柜台两侧松开。'],
  ],
  dialogue: [
    [['partner', '它停在那一刻，很久了。'], ['lead', '我刚才看见了一把蓝伞。']],
    [['lead', '这只杯子，你认识吗？'], ['partner', '是我妈的。她从来不用第二只。']],
    [['lead', '你想自己说，还是我先说？'], ['partner', '我来。让我再看一下照片。']],
    [['lead', '表修好了。'], ['partner', '谢谢你等我讲完。']],
  ],
}

const countdownStory: StoryDirection = {
  title: '屏幕上的一分钟',
  direction: '通过读秒建立紧迫感。主角用能做的一点帮助回应所见，给人物选择一个具体结果。',
  partner: '收件人',
  locations: ['楼下入口', '住宅楼走廊', '楼下等候区'],
  actions: [
    ['{主角}停在一栋住宅楼前，手中还拿着待交付的东西。', '{同伴}走来迎接，头顶浮出正在减少的数字。{主角}抬头，再低头核对手机。'],
    ['{同伴}接过东西便往楼里走。{主角}跟到走廊，询问对方需不需要帮忙。', '{同伴}拿出没电的手机，指了指等候区。{主角}拨通对方想联系的人。'],
    ['电话接通了。{同伴}一直想说的话停在嘴边。数字还在下降。', '{主角}把自己的手机放在两人之间，将要说的话让给{同伴}。', '{同伴}终于开口，同时在纸片上写下门牌。{主角}把纸片举到灯下。'],
    ['两人来到等候区，亮着的手机留在{同伴}手心。', '{主角}把别人的来电暂时静音，拉过一把椅子，陪{同伴}等门外的人。'],
  ],
  dialogue: [
    [['lead', '您好，我在门口。'], ['partner', '你在看什么？']],
    [['lead', '你想给谁打电话？我帮你拨。'], ['partner', '给我姐姐。她以为我还在生气。']],
    [['lead', '她在听，你有话可以说。'], ['partner', '姐，我就在楼下等你。']],
    [['partner', '我把门牌写清楚了。'], ['lead', '我陪你等。']],
  ],
}

const bookStory: StoryDirection = {
  title: '最后一张借阅卡',
  direction: '用旧书被划掉的一行和两个人的不同记忆，推动主角复原一段被遗漏的记录。',
  partner: '读者',
  locations: ['借阅柜台', '旧书架旁', '阅览桌'],
  actions: [
    ['{主角}打开今天最后一本待登记的旧书，一张折过的纸掉在桌角。', '{同伴}敲敲柜台，指出纸上被划掉的名字，说那是自己找了很久的人。'],
    ['{主角}与{同伴}比对旧书架留下的记录，发现同一行字出现了两次。', '{同伴}把自己留下的半张纸拿出来，两张纸的缺口对得上。'],
    ['拼好的纸露出另一行说明，划掉名字的人原本希望有人把书转交给下一个读者。', '{同伴}握住书脊，想把书带走。{主角}把末页打开，递上笔。', '{同伴}在最后一栏写下新的留言，笔落下后把书推回{主角}身边。'],
    ['两人把完整的纸夹回旧书，书在阅览桌上半开。', '{主角}把下一张借阅卡放在书边，桌前留了一把空椅子。'],
  ],
  dialogue: [
    [['lead', '这张纸不是馆里的。'], ['partner', '这个名字，我认识。']],
    [['lead', '边上的缺口能拼上。'], ['partner', '另一半我一直没舍得扔。']],
    [['lead', '你想留给下一位什么话？'], ['partner', '就写，我找到这本书了。']],
    [['lead', '给下一位读者。'], ['partner', '好，把椅子留在这儿吧。']],
  ],
}

const fallbackStory: StoryDirection = {
  title: '现场的选择',
  direction: '在原设定下安排一次可以在画面中看见的行动和后续结果，结尾交代主人公作出的选择。',
  partner: '同行人',
  locations: ['事发现场', '现场附近', '事发现场出口'],
  actions: [
    ['{主角}看见这一幕：{开端}', '眼看现场的情况发生变化，{主角}停下手中的事，叫{同伴}过来亲眼看看。'],
    ['{同伴}先提出一种解释。{主角}把两人都亲眼看到的情况写在同一张纸上。', '两人的记录在一个细节上对不上，{主角}划下标记，请{同伴}一起回到原来的位置。'],
    ['{主角}沿着刚才的顺序重做一遍，给{同伴}看见究竟在哪一步出现了变化。', '{同伴}指出两人各自漏看的一部分，对照之下，原本的分歧有了答案。', '{主角}把决定写在纸的背面，撕下一半交给{同伴}，两人各自拿好要做的那一部分。'],
    ['{主角}和{同伴}按约定回到出口，摊开纸，对照刚完成的事情。', '{主角}把划掉的猜测折进去，把两人确认过的那一面朝外留下。'],
  ],
  dialogue: [
    [['lead', '等一等，你也看一下。'], ['partner', '你刚才站在哪里？']],
    [['lead', '我只写我们都能确认的。'], ['partner', '这一处，我看到的和你不一样。']],
    [['lead', '我们再做一次。这次你盯着这里。'], ['partner', '这回对上了。剩下那一部分我来。']],
    [['lead', '照我们说好的做完了。'], ['partner', '这一面留着，以后还能看。']],
  ],
}

function directionFor(premise: string): StoryDirection {
  if (/(?:绝不|不能|不许|不要|不得|不允许|禁止|不可以|结局必须|结局只能)/u.test(premise)) return fallbackStory
  if (/纸鹤/u.test(premise) && /(?:地铁|站台|末班车|车站)/u.test(premise)) return craneStory
  if (/(?:修表|旧表|怀表|钟表|手表)/u.test(premise) && /(?:记忆|回忆|忘记)/u.test(premise)) return watchStory
  if (/(?:剩余寿命|寿命倒计时|生命倒计时|还能活多久)/u.test(premise)) return countdownStory
  if (/(?:图书馆|书店|图书管理员|旧书)/u.test(premise)) return bookStory
  return fallbackStory
}

function premiseHash(premise: string) {
  return createHash('sha256').update(premise).digest('hex')
}

function leadFrom(premise: string): string {
  const possibleNames = premise.matchAll(/(?:^|[，。！？；,:;\r\n])\s*([\p{Script=Han}]{2,3})(?=在|突然|发现|收到|捡到|走进|必须|决定|闯进|接到)/gu)
  for (const [, name] of possibleNames) {
    if (/^(?:一个|一位|一只|今天|突然|他|她|它|然后|故事|少年|少女|必须)/u.test(name)) continue
    const line = classifyScriptLine(`${name}：一句对白。`)
    if (line?.kind === 'dialogue' && line.speaker === name) return name
  }
  return /外卖员|修表匠|图书管理员|快递员|站务员|调酒师|清洁工|医生|学生|护士|老师|店员|机器人|女孩|男孩|爷爷|奶奶/u.exec(premise)?.[0] ?? '主角'
}

function singleLineSummary(premise: string) {
  const first = premise.trim().split(/[。！？!?\r\n]/u).find((part) => part.trim()) ?? premise
  const characters = Array.from(first.replace(/\s+/gu, ' ').trim())
  return `${characters.slice(0, 66).join('')}${characters.length > 66 ? '…' : '。'}`
}

function sourceLine(premise: string) {
  // Quote multiline inputs onto one physical line so the input cannot add scene headers.
  const quoted = /[\r\n\u2028\u2029]/u.test(premise)
    ? JSON.stringify(premise).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
    : premise
  return `创意：${quoted}`
}

function checkedPlan(plan: IdeaPlan): IdeaPlan {
  const result = ideaPlanSchema.safeParse(plan)
  if (!result.success || result.data.sourceHash !== premiseHash(result.data.premise)) {
    throw new HttpError(422, '创意策划与原始输入不一致。')
  }
  return result.data
}

export function planIdea(premise: string): IdeaPlan {
  if (!validText(premise) || premise.length > 8000) throw new HttpError(422, '一句话创意为空、过长或包含无效字符。')
  const story = directionFor(premise)
  const lead = leadFrom(premise)
  const partner = lead === story.partner ? '同伴' : story.partner
  const opening = singleLineSummary(premise)
  const beats = stages.map((stage, index) => ({
    stage,
    location: story.locations[stageLocations[index]],
    action: story.actions[index].map((action) => action
      .replaceAll('{主角}', lead)
      .replaceAll('{同伴}', partner)
      .replaceAll('{开端}', () => opening)).join('\n'),
  }))
  return ideaPlanSchema.parse({
    sourceHash: premiseHash(premise), premise, title: story.title, direction: story.direction,
    characters: [lead, partner], beats,
  })
}

export function draftIdea(plan: IdeaPlan): string {
  const input = checkedPlan(plan)
  const exchanges = directionFor(input.premise).dialogue
  const lines = [`剧名：${input.title}`, sourceLine(input.premise), '']
  let sceneNumber = 0
  let shotNumber = 0
  let previousLocation: string | undefined

  for (const [index, beat] of input.beats.entries()) {
    const actions = beat.action.split('\n')
    const durations = shotDurations[index]
    if (actions.length !== durations.length || actions.some((action) => !action.trim() || /\r/u.test(action))) {
      throw new HttpError(422, '创意策划缺少对应镜头的动作。')
    }
    if (beat.location !== previousLocation) {
      sceneNumber += 1
      lines.push(`第${sceneNumber}场：${beat.location}`, `人物：${input.characters.join('、')}`)
      previousLocation = beat.location
    }
    lines.push(`提示：${stageNames[index]}`)
    for (const [shotIndex, action] of actions.entries()) {
      shotNumber += 1
      lines.push(`镜头：${String(shotNumber).padStart(2, '0')}｜${durations[shotIndex]}秒`, `动作：${action}`)
      const quote = exchanges[index][shotIndex]
      if (quote) {
        const [role, words] = quote
        const name = role === 'partner' ? input.characters[1] ?? input.characters[0] : input.characters[0]
        lines.push(`${name}：${words}`)
      }
    }
    lines.push('')
  }
  return lines.join('\n').trimEnd()
}

export function reviewIdea(premise: string, plan: IdeaPlan, text: string) {
  const input = checkedPlan(plan)
  const [title, citedPremise] = text.split(/\r\n|\n|\r/u, 2)
  if (input.premise !== premise || title !== `剧名：${input.title}` || citedPremise !== sourceLine(premise)) {
    throw new HttpError(422, '草稿中的原始创意与输入不一致。')
  }

  const scenes = parseScenes(text)
  const shots = [...text.matchAll(/^镜头：[ \t]*(\d+)｜(\d+)秒[ \t]*$/gmu)]
  const plannedStages = [...text.matchAll(/^提示：([^\r\n]+)$/gmu)].map((match) => match[1])
  const durationSeconds = shots.reduce((total, match) => total + Number(match[2]), 0)
  const locations = new Set(scenes.map((scene) => scene.location))
  const segments = scenes.flatMap((scene) => parseSceneSegments(scene.text, scene.start))
  const dialogue = segments.filter(({ kind }) => kind === 'dialogue')
  const actions = segments.filter(({ kind }) => kind === 'action')
  const plannedActions = input.beats.flatMap((beat) => beat.action.split('\n'))
  const plannedLocations = [...new Set(input.beats.map((beat) => beat.location))]
  const actionsMatchPlan = plannedActions.length === shots.length && shots.every((match, index) => {
    const section = text.slice(match.index + match[0].length, shots[index + 1]?.index ?? text.length)
    return /^动作：([^\r\n]+)$/mu.exec(section)?.[1] === plannedActions[index]
  })
  if (plannedStages.join('、') !== stageNames.join('、') || scenes.length < 1 || locations.size > 3
    || locations.has('') || shots.length < 8 || shots.length > 12 || durationSeconds < 55 || durationSeconds > 65
    || !shots.every((match, index) => Number(match[1]) === index + 1 && Number(match[2]) > 0)
    || plannedLocations.length !== locations.size || plannedLocations.some((location) => !locations.has(location))
    || !actionsMatchPlan || dialogue.length < 4 || actions.length < shots.length
    || dialogue.some(({ speaker }) => !speaker || !input.characters.includes(speaker))) {
    throw new HttpError(422, '草稿缺少完整情节、有效镜头动作或人物对白。')
  }

  return {
    verdict: 'pass' as const,
    metrics: {
      sceneCount: scenes.length, shotCount: shots.length, durationSeconds,
      characterCount: new Set(dialogue.map(({ speaker }) => speaker)).size,
      dialogueCount: dialogue.length, actionCount: actions.length,
    },
    suggestions: [
      '人工核对新增人物、线索和结局是否符合创意，确认后再进入制作。',
      `镜头标注合计 ${durationSeconds} 秒，试读对白后可调整镜头时长。`,
    ],
  }
}
