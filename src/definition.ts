import { join } from 'node:path';
import { describeTools, type WorldDefinition } from 'cortico/world.ts';
import { PUKEY_DEFAULTS, PUKEY_ID, type PukeyConfigSection } from './config.ts';
import { PUKEY_TOOL_DECLS } from './tools.ts';
import { PukeyWorld } from './world.ts';

export const PUKEY: WorldDefinition<PukeyConfigSection> = {
  id: PUKEY_ID,
  label: '酒鬼女神的酒诡',
  defaults: () => structuredClone(PUKEY_DEFAULTS),
  preflight: () => {
    if (process.platform !== 'win32') throw new Error('酒鬼女神的酒诡 World 只支持 Windows。');
  },
  create: (ctx) => new PukeyWorld({ cfg: ctx.cfg, timezone: ctx.timezone, dir: join(ctx.dataDir, PUKEY_ID), persist: (patch) => ctx.persist(patch) }),
  describe: {
    tools: describeTools(PUKEY_TOOL_DECLS, {
      pukey_observe: { zh: '看双方醉酒度、这回合的酒、桌上的杯子、手里的酒诡,或当前页面的字和选项。', en: 'Reads both gauges, the drinks on offer, the glasses, the hand, or the open page and its options.' },
      pukey_play: { zh: '一次定下一个或几个回合:换不换酒、用哪些酒诡、喝哪一杯。', en: 'Decides one or several whole turns at once: change the drinks or not, which tricks to play, which glass to drink.' },
      pukey_go: { zh: '在酒吧里走到一个地方并用它:搜灵魂、看东西、找梵开始下一轮。', en: 'Walks to a place in the bar and uses it: search for a soul, look at things, or sit down for the next round.' },
      pukey_choose: { zh: '选当前页面上的一个选项。', en: 'Picks an option on the open page.' },
      pukey_look: { zh: '看一眼游戏画面。', en: 'Takes a picture of the game.' },
      pukey_press: { zh: '按一下确认、返回或方向键。', en: 'Presses confirm, escape or an arrow key.' },
    }),
    events: [
      { type: 'pukey.state', description: { zh: '游戏关了,或连接断开。', en: 'The game went off, or the connection broke.' }, trigger: 'flush' },
      { type: 'pukey.choice', description: { zh: '轮到 Coo 决定:新的一批酒、选杯、酒吧里走动,或一个有选项的页面。', en: 'A decision is open: new drinks, the glass to drink, a walk in the bar, or a page with options.' }, trigger: 'flush' },
      { type: 'pukey.drank', description: { zh: '双方喝完一杯后的醉酒度,动画还在演的时候就送到。', en: 'Both gauges after a drink, sent while the animation still plays.' }, trigger: 'flush' },
      { type: 'pukey.result', description: { zh: '有人吐了,这一轮分出胜负。', en: 'Somebody threw up and the round is decided.' }, trigger: 'flush' },
      { type: 'pukey.talk', description: { zh: '剧情里的对白(游戏原文),攒几句一起送。', en: 'Dialogue of a scene in the game\'s own words, a few lines at a time.' }, trigger: 'debounce' },
    ],
  },
};
