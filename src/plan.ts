/** The turns the bot has decided on: parsing `pukey_play`, and the wording of a turn. */

export interface Trick {
  card: string;
  glasses: number[];
  /** What the coin of a trick should bring: its front turns the drink into water, its back into the strongest one. */
  want?: 'water' | 'spirit';
}
export interface Turn {
  /** `change` swaps the drinks once and ends there: the new ones have to be looked at. */
  drinks: 'accept' | 'change';
  tricks: Trick[];
  /** Counted from the left, from 1. Absent: the turn stops once the tricks are done. */
  glass: number | null;
}

export const MAX_TURNS = 4;

function whole(v: unknown, what: string): number {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 9) throw new Error(`${what}要写从左数第几杯(1、2、3)`);
  return n;
}

export function parseTurns(raw: unknown): Turn[] {
  let v = raw;
  if (typeof v === 'string') try { v = JSON.parse(v); } catch { throw new Error('turns 不是合法的 JSON'); }
  if (v && typeof v === 'object' && !Array.isArray(v)) v = [v];
  if (!Array.isArray(v) || !v.length) throw new Error('turns 至少要有一个回合');
  if (v.length > MAX_TURNS) throw new Error(`一次最多排 ${MAX_TURNS} 个回合`);
  return v.map((t: Record<string, unknown>, i) => {
    const at = `第 ${i + 1} 个回合:`;
    if (!t || typeof t !== 'object') throw new Error(`${at}要写成对象`);
    const drinks = t.drinks ?? 'accept';
    if (drinks !== 'accept' && drinks !== 'change') throw new Error(`${at}drinks 只能是 accept 或 change`);
    const list = t.tricks === undefined || t.tricks === null ? [] : Array.isArray(t.tricks) ? t.tricks : [t.tricks];
    const tricks = list.map((k: unknown): Trick => {
      if (typeof k === 'string') return { card: k, glasses: [] };
      const o = k as { card?: unknown; glasses?: unknown; want?: unknown };
      if (!o || typeof o.card !== 'string' || !o.card.trim()) throw new Error(`${at}tricks 里每一项都要写 card`);
      const g = o.glasses === undefined || o.glasses === null ? [] : Array.isArray(o.glasses) ? o.glasses : [o.glasses];
      return { card: o.card.trim(), glasses: g.map((x) => whole(x, `${at}「${o.card as string}」的 glasses `)), ...(o.want === 'water' || o.want === 'spirit' ? { want: o.want } : {}) };
    });
    const glass = t.glass === undefined || t.glass === null ? null : whole(t.glass, `${at}glass `);
    if (drinks === 'change' && (tricks.length || glass)) throw new Error(`${at}change 换完酒要先看新的酒,这个回合别写 tricks 和 glass`);
    if (drinks === 'change' && i < v.length - 1) throw new Error(`${at}change 后面不能再排回合`);
    return { drinks, tricks, glass };
  });
}

/** Card names, as a list or as one string. */
export function parseNames(raw: unknown): string[] {
  const list = raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : String(raw).split(/[、,，]/);
  return list.map((x) => String(x).replace(/[「」\s]/g, '')).filter(Boolean);
}

export function turnText(t: Turn): string {
  if (t.drinks === 'change') return '换一批酒';
  const parts = t.tricks.map((k) => `用「${k.card}」${k.glasses.length ? `(第 ${k.glasses.join('、')} 杯${k.want ? `,想要${k.want === 'water' ? '水' : '烈酒'}` : ''})` : ''}`);
  parts.push(t.glass ? `喝第 ${t.glass} 杯` : '先不选杯');
  return parts.join(' → ');
}
