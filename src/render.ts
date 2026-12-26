/** The text the model reads. Everything here is on the player's screen at that moment. */
import { BAR_DOOR, STOOL, type HandCard, type Place } from './driver.ts';
import { glasses, options, place, textRows, texts, ticked, type Option, type Watched } from './state.ts';

export interface OfferedDrink { name: string; strength: number; text: string }
export interface Table { drinks: OfferedDrink[]; bonus: string; changeCost: string }

const flat = (s: string) => s.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
const locked = (o: Option) => /^[?？]+$/.test(o.label);

const searching = (s: Watched) => /Search/.test(s.pawn?.class ?? '');

export function headLine(s: Watched): string {
  const b = s.battle;
  const p = s.progress;
  return [b ? (searching(s) ? `下一轮是第 ${b.round} 轮` : `第 ${b.round} 轮第 ${b.turn + 1} 回合`) : '', p ? `金币 ${p.coins}` : '', p && p.maxLp > 0 ? `蜡烛 ${p.lp}` : ''].filter(Boolean).join(',');
}

export function drunkLine(s: Watched): string {
  const { me, her } = s.battle ?? {};
  return me && her && !searching(s) ? `醉酒度:你 ${me.now}/${me.max},梵 ${her.now}/${her.max}。` : '';
}

/** The rules in force, in full the first time and by name afterwards. */
export function ruleLines(s: Watched, known: Set<string>): string[] {
  return (s.battle?.rules ?? []).map((r) => {
    const key = `rule ${r.id}`;
    if (known.has(key)) return `梵的规则「${r.name}」生效中。`;
    known.add(key);
    return `梵的规则「${r.name}」:${flat(r.text.flat()[0] ?? '')}`;
  });
}

export function drinksLine(t: Table): string {
  const list = t.drinks.map((d) => `${d.name} ${d.strength}`).join('、');
  const notes = t.drinks.filter((d, i, a) => d.text && a.findIndex((x) => x.name === d.name) === i).map((d) => `${d.name}:${flat(d.text)}`);
  return [
    `这回合的酒:${list || '还没摆出来'}。${t.bonus}${t.changeCost ? `换一批要 ${t.changeCost} 金币。` : ''}`,
    ...notes,
  ].join('\n');
}

export function glassesLine(s: Watched): string {
  const list = glasses(s);
  if (!list.length) return '';
  return `桌上从左数:${list.map((g) => `第 ${g.n} 杯${g.shown ? `是 ${g.shown.name} ${g.shown.strength}` : g.label ? '' : '看不见'}${g.times !== 1 ? `(×${g.times})` : ''}${g.label ? `标着「${g.label}」` : ''}${g.mine ? '(你已经拿了)' : ''}`).join(',')}。`;
}

/** A card in full the first time; afterwards its name and whether it can be played. `known` remembers. */
export function cardLine(c: HandCard, known: Set<string>): string {
  const title = `「${c.name}」${c.rank > 0 ? `Lv.${c.rank + 1}` : ''}`;
  const state = c.usable ? (c.cost ? `(用一次 ${c.cost} 金币)` : '') : `(${c.why})`;
  if (known.has(title)) return title + (c.why === '醉酒度不够' && c.need ? `(${c.need})` : state);
  known.add(title);
  return `${title}${state}:${c.text}${c.need ? `(${c.need})` : ''}`;
}

export function handLines(cards: HandCard[], limit: number, known: Set<string>): string[] {
  if (!cards.length) return ['手里没有酒诡。'];
  const lines = cards.map((c) => cardLine(c, known));
  return lines.some((l) => l.includes(':')) ? [`手里的酒诡(${cards.length}/${limit}):`, ...lines.map((l) => `- ${l}`)] : [`手里的酒诡(${cards.length}/${limit}):${lines.join('')}。`];
}

export function searchLines(places: Place[]): string[] {
  const souls = places.filter((p) => p.outlined && p.costs);
  const other = places.filter((p) => !souls.includes(p) && p.id !== STOOL && p.id !== BAR_DOOR);
  const restroom = places.some((p) => p.id === BAR_DOOR);
  return [
    restroom ? '在厕所里。' : '在酒吧里走动。',
    souls.length ? `发着光、能搜的:${souls.map((p) => p.name).join('、')}。` : '没有能搜的地方了。',
    other.length ? `也能看看:${other.map((p) => p.name).join('、')}。` : '',
    places.some((p) => p.id === STOOL) ? '去「高脚凳」找梵说话,就开始下一轮。' : '',
    restroom ? '走「回吧台的门」,就回去重打这一轮。' : '',
  ].filter(Boolean);
}

export function optionNames(opts: Option[], difficulty: number | null = null): string {
  return opts.filter((o) => !locked(o)).map((o) => o.label.replace(/^(.+?)(?: (\d+))?$/, (_, name, price) => `「${name}」${price ? `(${price} 金币)` : ''}`) + (ticked(o, difficulty) ? '(已勾选)' : '')).join(' ');
}

/** Always on screen, and told in the first line already. */
const FIXTURE = /^WB_(MainGame|SharedDialogue|ComicEvent|SearchMode|InteractInputButton|AutoSaveToast|LevelRoundBanner|Title)(\/|$)|WB_Coin|HandCheckButton|StatusCheckButton|GameMenuOpenButton/;

/** A page's words and its options. */
export function pageLines(s: Watched): string[] {
  const ui = s.ui ?? [];
  const opts = options(ui, s.menu).filter((o) => o.on);
  const said = opts.flatMap((o) => [o.label, ...o.label.split(' ')]);
  const words = textRows(ui.filter((n) => !FIXTURE.test(place(n))), /./)
    .map((row) => row.map(flat).filter((t) => t && !said.includes(t) && !/^[?？]+$/.test(t)))
    // the growth page draws an arrow between the old number and the new one
    .map((row) => (row.length === 3 && !/\d/.test(row[0]!) && row.slice(1).every((t) => /^\d+$/.test(t)) ? `${row[0]} ${row[1]}→${row[2]}` : row.join(' ')))
    .filter(Boolean);
  const unknown = opts.filter(locked).length;
  return [
    opts.some((o) => o.where.startsWith('WB_Title')) ? '标题画面。' : words.join('\n'),
    `选项:${optionNames(opts, s.difficulty) || '无'}${unknown ? `(还有 ${unknown} 个没解锁的)` : ''}`,
  ].filter(Boolean);
}

/** What the table widgets say besides the drinks themselves. */
export function tableTexts(s: Watched): { bonus: string; changeCost: string } {
  const ui = s.ui ?? [];
  const parts = texts(ui, /^WB_MainGame_DrinkDeckBonus/).map(flat).map((t) => t.replace(/ : /, ' '));
  const total = parts.find((t) => /^\+/.test(t));
  const bonus = total ? `就喝这批能拿 ${total.replace(/\D/g, '')} 金币(${parts.filter((t) => t !== total && /\d/.test(t)).join(',')})。` : '';
  const cost = ui.filter((n) => n.kind === 'text' && place(n) === 'WB_Choise' && /^\d+$/.test(n.text ?? '')).sort((a, b) => a.x - b.x)[0];
  return { bonus, changeCost: cost?.text ?? '' };
}
