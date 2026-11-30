import { CloudMoon, HeartHandshake, Sparkles } from '@lucide/vue'

export const skillPresets = [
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
] as const
