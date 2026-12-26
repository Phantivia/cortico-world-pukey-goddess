/** Tool declarations; `PukeyWorld.tools()` binds the handlers. */
import type { ToolDef } from 'cortico/core/types.ts';
import { MAX_TURNS } from './plan.ts';

type Decl = Omit<ToolDef, 'handler'>;

export const PUKEY_TOOL_DECLS: readonly Decl[] = [
  {
    name: 'pukey_observe',
    tags: ['read', 'snapshot'],
    description: '看当前状态:双方醉酒度、这回合的酒、桌上的杯子(只有揭开的才有数)、手里的酒诡和说明、梵的规则、金币,或当前页面上的字和选项。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'pukey_play',
    tags: ['act'],
    endsTurn: true,
    description: '拼酒:一次把整个回合定下来,游戏里自动做完。喝下去的结果和下一回合的酒各有事件送来。再次调用会换掉还没开始的安排。',
    parameters: {
      type: 'object',
      properties: {
        turns: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_TURNS,
          description: '第一项是当前(或马上开始的)回合,后面几项是接下来的回合,一回合接一回合做下去。',
          items: {
            type: 'object',
            properties: {
              drinks: { type: 'string', enum: ['accept', 'change'], description: 'accept 就喝这批酒(默认);change 换一批,换完停下来等你看新的酒' },
              tricks: {
                type: 'array',
                description: '选杯之前按顺序用的酒诡',
                items: {
                  type: 'object',
                  properties: {
                    card: { type: 'string', description: '酒诡的名字' },
                    glasses: { type: 'array', items: { type: 'integer', minimum: 1 }, description: '这张酒诡要指定酒杯时,从左数第几杯;让你多喝一杯的,写要喝的几杯' },
                    want: { type: 'string', enum: ['water', 'spirit'], description: '抛硬币的酒诡:想停在水(water)还是烈酒(spirit)那一面。硬币转得快,不一定停得准' },
                  },
                  required: ['card'],
                },
              },
              glass: { type: 'integer', minimum: 1, description: '喝从左数第几杯。不写就在用完酒诡后停下,看了结果再定' },
            },
            required: [],
          },
        },
        discard: { type: 'array', items: { type: 'string' }, description: '抽到牌超出手牌上限时,按这个顺序弃的酒诡;不写就停下来等你选' },
      },
      required: ['turns'],
    },
  },
  {
    name: 'pukey_go',
    tags: ['act'],
    description: '在酒吧里走动时,走到一个地方并用它:搜灵魂、看东西,或找梵开始下一轮。返回那里出现的页面或对话。',
    parameters: {
      type: 'object',
      properties: {
        place: { type: 'string', description: '状态里列出的地点名' },
        then: { type: 'string', description: '那里出现选项时直接选这一个(选项上的字);不写就停在页面上' },
      },
      required: ['place'],
    },
  },
  {
    name: 'pukey_choose',
    tags: ['act'],
    description: '选当前页面上的一个选项或按钮,返回接下来的画面。选酒杯时写第几杯或杯上的字;弃牌时写要弃的酒诡名,几张用顿号隔开。',
    parameters: { type: 'object', properties: { option: { type: 'string', description: '选项上的字' } }, required: ['option'] },
  },
  {
    name: 'pukey_look',
    tags: ['read'],
    description: '看一眼游戏画面。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'pukey_press',
    tags: ['act'],
    description: '按一下键:escape 打开或关掉菜单,enter 确认,方向键移动选中项。',
    parameters: { type: 'object', properties: { key: { type: 'string', enum: ['enter', 'escape', 'up', 'down', 'left', 'right'] } }, required: ['key'] },
  },
];
