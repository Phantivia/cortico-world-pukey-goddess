import { describe, expect, it } from 'vitest';
import type { ObjectRef, UiNode } from '../src/link.ts';
import { around, cellSpot, findWay, type Grid } from '../src/nav.ts';
import { parseNames, parseTurns } from '../src/plan.ts';
import { cardLine, glassesLine, pageLines } from '../src/render.ts';
import { banner, discardCount, emptyState, findOption, HAND_CARD, options, screenOf, type RawGlass, type Watched } from '../src/state.ts';

const ref = (name: string, cls = name): ObjectRef => ({ ref: `@${name}:1`, class: cls, name });
const node = (kind: UiNode['kind'], where: string, name: string, extra: Partial<UiNode> = {}): UiNode => ({ kind, in: where, class: '', name, x: 0.5, y: 0.5, w: 0.1, h: 0.05, ...(kind === 'button' ? { on: true, ref: `@${where}:1` } : {}), ...extra });
const nav = (where: string, extra: Partial<UiNode> = {}) => node('button', where, 'NavButton', extra);
const text = (where: string, t: string, extra: Partial<UiNode> = {}) => node('text', where, 'Text', { text: t, ...extra });
const glass = (name: string, x: number, extra: Partial<RawGlass> = {}): RawGlass => ({ me: ref(name), drink: '地狱龙舌兰', strength: 5, open: false, times: 1, label: '', aim: false, by: null, at: { X: x, Y: 0, Z: 0 }, ...extra });
const state = (over: Partial<Watched>): Watched => ({ ...emptyState(), locked: false, ...over });

const CHOICE = [
  nav('WB_Choise_C_9/NavButtonLeft', { x: 0.13, y: 0.85, w: 0.25 }), nav('WB_Choise_C_9/NavButtonRight', { x: 0.89, y: 0.8, w: 0.2 }),
  text('WB_Choise_C_9', '更改', { x: 0.12, y: 0.82 }), text('WB_Choise_C_9', '100', { x: 0.13, y: 0.87 }), text('WB_Choise_C_9', '接受', { x: 0.91, y: 0.8 }),
];

describe('options', () => {
  it('names a button after the text that lies on it, though the text belongs to the page', () => {
    expect(options(CHOICE, null).map((o) => o.label)).toEqual(['接受', '更改 100']);
  });

  it('offers only the entries of the menu on top', () => {
    const ui = [...CHOICE, nav('WB_TutorialDialog_C_3/OkButton'), text('WB_TutorialDialog_C_3/OkButton', 'OK')];
    expect(options(ui, ref('WB_TutorialDialog_C_3')).map((o) => o.label)).toEqual(['OK']);
  });

  it('leaves out buttons that open a browser or delete the save', () => {
    const ui = ['Button_NewGame', 'Button_Discord', 'Button_StreamGuide', 'Button_DeleteSaveGame'].flatMap((b) => [nav(`WB_Title_C_1/${b}`), text(`WB_Title_C_1/${b}`, b)]);
    expect(options(ui, null).map((o) => o.label)).toEqual(['Button_NewGame']);
  });

  it('prefers the exact label over one that merely contains it', () => {
    const list = options([nav('A/B1', { y: 0.1 }), text('A/B1', '不喝', { y: 0.1 }), nav('A/B2', { y: 0.9 }), text('A/B2', '喝', { y: 0.9 })], null);
    expect(findOption(list, '喝')?.label).toBe('喝');
  });
});

describe('screenOf', () => {
  const table = { on: true, glasses: [glass('a', 0), glass('b', 26), glass('c', -26)], others: [] };

  it('tells the glass to drink from the target of a trick', () => {
    const ui = [text('WB_MainGame_C_1/SelectGlassGuide', '选吧')];
    const tags = ['Bacchus.MainGame.State.PlayerSelectGlass'];
    expect(screenOf(state({ select: table, tags, ui }))).toBe('glass');
    expect(screenOf(state({ select: { ...table, glasses: table.glasses.map((g) => ({ ...g, aim: true })) }, ui: [] }))).toBe('target');
    // 恶魔的祝福 leaves its target marks on for the pick that follows
    expect(screenOf(state({ select: { ...table, glasses: table.glasses.map((g) => ({ ...g, aim: true })) }, tags, ui }))).toBe('glass');
    // numbers showing before the shuffle: on the table, not up for choice
    expect(screenOf(state({ select: table, ui }))).toBe('busy');
    // a scene that asks with glasses has no match phase
    expect(screenOf(state({ select: table, scripts: [{ from: 'CS_EVENT_230_00', at: 'BCS_ChobiCommand_WaitSelectGlass' }], ui }))).toBe('glass');
  });

  it('does not take a card on its way into the hand for the cards page', () => {
    const card = nav('WB_MainGame_BeforeStart_V2_C_1/Card_11', { item: '查验' });
    const duel = [nav('WB_MainGame_BeforeStart_V2_C_1/WB_ChoiseHandItem_Right', { x: 0.9 }), text('WB_MainGame_BeforeStart_V2_C_1/WB_ChoiseHandItem_Right', '对决', { x: 0.9 })];
    expect(screenOf(state({ ui: [card] }))).toBe('busy');
    expect(screenOf(state({ ui: [card, ...duel] }))).toBe('cards');
    const full = node('text', 'WB_MainGame_BeforeStart_V2_C_1', 'DiscardMessageText', { text: '超出手牌上限' });
    expect(screenOf(state({ ui: [card, ...duel, full] }))).toBe('discard');
    // on the layout for six cards the first one has no number
    expect(HAND_CARD.test(options([nav('WB_MainGame_BeforeStart_V2_C_1/Card', { item: '双杯双饮' })], null)[0]!.where)).toBe(true);
    expect(HAND_CARD.test(duel[0]!.in)).toBe(false);
  });

  it('turns a page with nothing but an OK by itself, a page with a choice never', () => {
    const ok = [nav('WB_SoulResult_C_1/OkButton'), text('WB_SoulResult_C_1/OkButton', 'OK')];
    expect(screenOf(state({ ui: ok }))).toBe('ok');
    expect(screenOf(state({ ui: CHOICE }))).toBe('menu');
  });
});

describe('what the model is told', () => {
  const s = state({ select: { on: true, glasses: [glass('a', 0), glass('b', 26, { open: true }), glass('c', -26)], others: [] } });

  it('gives a drink only for a glass whose number is showing, counted from the left', () => {
    expect(glassesLine(s)).toBe('桌上从左数:第 1 杯看不见,第 2 杯看不见,第 3 杯是 地狱龙舌兰 5。');
  });

  it('explains a card once and names it afterwards', () => {
    const known = new Set<string>();
    const card = { id: 1, name: '查验', rank: 0, text: '辨认一只酒杯', need: '醉酒度要到 1', cost: 0, passive: false, usable: true, why: '' };
    expect(cardLine(card, known)).toContain('辨认一只酒杯');
    expect(cardLine({ ...card, usable: false, why: '被封住了' }, known)).toBe('「查验」(被封住了)');
  });

  it('says which difficulty is ticked', () => {
    const ui = ['Card_Normal', 'Card_Hard'].flatMap((c, i) => [nav(`WB_DifficultySelect_C_1/${c}`, { y: 0.2 + i / 2 }), text(`WB_DifficultySelect_C_1/${c}`, c === 'Card_Hard' ? '【加浓】' : '【纯饮】', { y: 0.2 + i / 2 })]);
    expect(pageLines(state({ ui, difficulty: 1 }))).toEqual(['选项:「【纯饮】」 「【加浓】」(已勾选)']);
  });

  it('reads the words across the middle of the screen', () => {
    expect(banner(state({ ui: [text('WB_MessageBlackBelt_C_5', '门锁上了。')] }))).toBe('门锁上了。');
  });

  it('keeps the words of a page beside its options', () => {
    const ui = [...CHOICE, text('WB_MainGame_SuggestFamRule_C_1/Dialogue', '候选酒瓶中会混入“地狱生命之水”。'), text('WB_MainGame_C_1/WB_Coin', '176')];
    expect(pageLines(state({ ui }))).toEqual(['候选酒瓶中会混入“地狱生命之水”。', '选项:「接受」 「更改」(100 金币)']);
  });
});

describe('parseTurns', () => {
  it('names the turn and what is wrong with it', () => {
    expect(() => parseTurns([{ glass: 1 }, { glass: '左' }])).toThrow(/第 2 个回合.*第几杯/);
    expect(() => parseTurns([{ drinks: 'change', glass: 1 }])).toThrow(/change/);
    expect(() => parseTurns([])).toThrow(/至少/);
  });

  it('accepts one turn, a JSON string, and a trick written as its name', () => {
    expect(parseTurns('{"tricks":["冷静"],"glass":2}')).toEqual([{ drinks: 'accept', tricks: [{ card: '冷静', glasses: [] }], glass: 2 }]);
  });
});

describe('discarding', () => {
  it('reads how many cards have to go', () => {
    expect(discardCount([text('WB_MainGame_BeforeStart_V2_C_1/WB_ChoiseHandItem_Right', '弃牌\n(0/2)')])).toBe(2);
  });
  it('takes names as a list or in one string', () => {
    expect(parseNames('「查验」、查验')).toEqual(['查验', '查验']);
  });
});

describe('findWay', () => {
  // a counter across the room, open at its right end
  const rows = ['.......', '######.', '.......'];
  const g: Grid = { x0: 0, y0: 0, step: 10, cols: 7, rows: 3, free: rows.join('').split('').map((c) => c === '.') };

  it('goes around the counter and ends at the reachable cell nearest to the target', () => {
    const way = findWay(g, { x: 0, y: 0 }, { x: 0, y: 20 })!;
    expect(way.at(-1)).toEqual(cellSpot(g, 0, 2));
    expect(way.some((p) => p.x === 60 && p.y === 0)).toBe(true);
  });

  it('offers standing places on the free floor around a thing', () => {
    const spots = around(g, { x: 30, y: 10 }, 10);
    expect(spots.length).toBeGreaterThan(0);
    expect(spots.every((p) => p.y !== 10 || p.x === 60)).toBe(true);
  });

  it('gives up when the start is off the floor', () => {
    expect(findWay(g, { x: 500, y: 500 }, { x: 0, y: 0 })).toBeNull();
  });
});
