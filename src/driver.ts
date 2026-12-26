/**
 * Plays inputs and moves the game along between decisions. Every input goes through the game's own
 * focus and confirm handling and is checked against what changed on screen; an input the game did
 * not take (its first one after a switch between mouse and keys, or one during a fade) is repeated.
 */
import type { GameLink } from './link.ts';
import { around, findWay, type Grid, type Spot } from './nav.ts';
import { banner, discardCount, DUEL, emptyState, glasses, HAND_CARD, options, screenOf, ticked, waitsAt, WATCH_PATHS, type Card, type Option, type Screen, type Watched } from './state.ts';

const VK = { enter: 13, escape: 27, left: 37, up: 38, right: 39, down: 40, w: 87, e: 69 } as const;
export type KeyName = 'enter' | 'escape' | 'left' | 'up' | 'right' | 'down';
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** References are kept as what is asked of them: an address, or the name of the class. */
function plain(key: string, v: unknown): unknown {
  if (key === 'focus') return (v as { ref: string } | null)?.ref ?? null;
  if (key === 'coin') return (v as { me: { ref: string }; on: boolean } | null)?.on ? (v as { me: { ref: string } }).me.ref : null;
  if (key === 'scripts') return (v as Array<{ from: { name: string } | null; at: { class: string } | null }> | null)?.map((x) => ({ from: x.from?.name ?? null, at: x.at?.class ?? null })) ?? null;
  return v;
}

const PLAYER = '#BCS_SearchModeCharacter';
const SELECT = '#BCS_ActorSelectionSubsystem';

export interface HandCard {
  id: number;
  name: string;
  /** 0 is the first level. */
  rank: number;
  text: string;
  need: string;
  /** Coins its use costs under her rules. */
  cost: number;
  /** Works by being held and cannot be played. */
  passive: boolean;
  usable: boolean;
  why: string;
}
export interface CardInfo extends HandCard { option: Option; card: Card }

export interface Place {
  id: number;
  name: string;
  /** The soul waiting there, once its page has been read. */
  outlined: boolean;
  ref: string;
  at: { X: number; Y: number; Z: number };
  costs: boolean;
}

/** `EBCS_SearchModeInteractPointID`. */
const PLACES: Record<number, string> = {
  1: '酒吧大门', 2: '里屋的门', 3: '留声机', 4: '留声机底座', 5: '书堆', 6: '墙上的镜子', 7: '右边的画', 8: '左边的画', 9: '盔甲', 10: '吧台酒架', 11: '梵的钱包',
  12: '厕所的镜子', 13: '高脚凳(跟梵说话)', 14: '厕所门', 15: '回吧台的门', 16: '台面上的东西', 17: '台面上的东西', 18: '特别的地方', 19: '厕所的画',
  20: '台上的兔子', 21: '箱子旁的兔子', 22: '里屋旁的兔子', 23: '桌下的兔子', 24: '厕所的兔子', 25: '宝箱旁的兔子', 26: '里屋的门(从里面)', 27: '里屋的文件',
  28: '椅子上的兔子', 29: '里屋的便条', 30: '盔甲旁凳子上的兔子', 31: '吧台的画', 32: '里屋的画', 33: '厕所门边的画',
};
export const STOOL = 13;
/** Out of the restroom, back to the round that was lost. */
export const BAR_DOOR = 15;
/** West of this wall is the back room. */
const BACK_ROOM_X = -460;

/** `EBCS_TrickUseDenyReason`. */
const DENY = ['', '不能用', '不能选', '醉酒度不够', '被梵的规则禁用', '这一类被锁住了', '金币不够', '被封住了', '没有可以用的酒杯'];

export class Driver {
  state: Watched = emptyState();
  /** The World's own actions hold the automatic page turning back. */
  acting = 0;
  /** Seconds are measured from when the current page or line appeared. */
  private lineSince = 0;
  private lineKey = '';
  private pressedAt = 0;
  private okSince = 0;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private readonly watchers = new Set<() => void>();
  /** Where things are in the room the player is in, usable or not. */
  private room: Spot[] = [];

  constructor(
    private readonly link: GameLink,
    private readonly pace: () => { lineMs: number; charMs: number; voiceMs: number; okMs: number; skipOpening: boolean },
    private readonly onError: (text: string) => void,
  ) {}

  async start(hz: number): Promise<void> {
    await this.link.request('watch', { hz, paths: WATCH_PATHS, items: ['SkillData.ItemName', 'SkillItem.ItemName'] });
    this.timer = setInterval(() => { void this.tick(); }, 80);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  update(changed: Record<string, unknown>): void {
    for (const [k, v] of Object.entries(changed)) {
      const broken = v !== null && typeof v === 'object' && typeof (v as { error?: unknown }).error === 'string';
      // an object can vanish between two reads; the next poll has the truth
      (this.state as unknown as Record<string, unknown>)[k] = broken ? null : plain(k, v);
    }
    const t = this.state.talk;
    const key = t ? `${t.id}|${t.text}` : '';
    if (key !== this.lineKey) { this.lineKey = key; this.lineSince = Date.now(); this.pressedAt = 0; }
    for (const w of [...this.watchers]) w();
  }

  get screen(): Screen { return screenOf(this.state); }
  is(screen: Screen): boolean { return this.screen === screen; }

  /** Resolves true once `pred` held for `holdMs`, false when `ms` ran out. */
  until(pred: () => boolean, ms: number, holdMs = 0): Promise<boolean> {
    return new Promise((done) => {
      const end = Date.now() + ms;
      let since = 0;
      const check = () => {
        if (pred()) {
          since ||= Date.now();
          if (Date.now() - since >= holdMs) return finish(true);
        } else since = 0;
        if (Date.now() >= end) finish(false);
      };
      const timer = setInterval(check, 40);
      const finish = (ok: boolean) => { clearInterval(timer); this.watchers.delete(check); done(ok); };
      this.watchers.add(check);
      check();
    });
  }

  /* ---------- pages that need no decision ---------- */

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = Date.now();
      const { lineMs, charMs, voiceMs, okMs } = this.pace();
      const t = this.state.talk;
      const screen = this.screen;
      if (screen === 'ok' && !this.state.locked) {
        this.okSince ||= now;
        if (now - this.okSince >= okMs) {
          const o = options(this.state.ui ?? [], this.state.menu).find((x) => x.on);
          if (o) await this.press(o).catch(() => undefined);
          this.okSince = 0;
        }
        return;
      }
      // the notice shown while the game boots waits for any key
      if (screen === 'busy' && (this.state.ui ?? []).some((n) => n.name === 'TextBlock_Body' && /^WB_Boot/.test(n.in))) {
        this.okSince ||= now;
        if (now - this.okSince >= Math.max(okMs, 1500)) {
          await this.link.key(VK.enter);
          this.okSince = now;
        }
        return;
      }
      this.okSince = 0;
      if (this.pace().skipOpening && screen === 'busy') {
        const skip = this.options().find((o) => o.on && /^WB_Boot\/SkipButton/.test(o.where));
        if (skip) return void (await this.press(skip).catch(() => undefined));
      }
      if (screen === 'keys' && !this.acting) {
        const key = this.state.select?.others.find((o) => o && !/Glass/.test(o.class));
        if (key && now - this.pressedAt > 1500) {
          this.pressedAt = now;
          await this.pickActor(key.ref);
        }
        return;
      }
      const next = waitsAt(this.state, 'BCS_ChobiCommand_WaitNext');
      if (!t || (!t.waiting && !next) || this.acting || (screen !== 'busy' && screen !== 'search')) return;
      const age = now - this.lineSince;
      // a picture without a line gets the time of a short one
      if (age < lineMs + (t.waiting ? charMs * t.text.length : 1500)) return;
      if (t.voice && age < voiceMs && (await this.link.request('call', { on: t.voice.ref, fn: 'IsPlaying' }).then((r) => (r as { ReturnValue?: boolean }).ReturnValue, () => false))) return;
      if (now - this.pressedAt < (t.waiting ? 700 : 2200)) return;
      this.pressedAt = now;
      await this.link.key(VK.enter);
    } catch (err) {
      this.onError((err as Error).message);
    } finally {
      this.ticking = false;
    }
  }

  /* ---------- menus ---------- */

  options(): Option[] { return options(this.state.ui ?? [], this.state.menu); }

  private signature(): string {
    const s = this.state;
    return JSON.stringify([s.menu?.ref, s.difficulty, this.screen, s.select?.on, s.talk?.id, (s.ui ?? []).length > 0, this.options().map((o) => [o.label, o.on])]);
  }

  async key(name: KeyName): Promise<void> { await this.link.key(VK[name]); }

  /**
   * Highlights a menu entry and confirms it once the game says that this entry is the highlighted
   * one; the skip and cancel buttons are outside the menus and take a click.
   */
  async press(o: Option): Promise<void> {
    this.acting++;
    try {
      if (ticked(o, this.state.difficulty)) return;
      const before = this.signature();
      for (let i = 0; i < 4; i++) {
        // a second confirm must never land on the page that the first one brought up
        if (i && !this.options().some((x) => x.ref === o.ref && x.where === o.where && x.on)) return;
        if (o.name === 'NavButton') {
          await this.link.call(o.ref, 'SetFocus');
          if (!(await this.until(() => this.state.focus === o.ref, 500))) continue;
          await this.link.key(VK.enter);
        } else {
          await this.link.request('mouse', { action: 'move', x: o.x + 0.004, y: o.y + 0.004 });
          await sleep(60);
          await this.link.request('mouse', { action: 'click', x: o.x, y: o.y });
        }
        if (await this.until(() => this.signature() !== before || this.state.locked === true, 2500)) return;
      }
      throw new Error(`「${o.label}」按了没有反应`);
    } finally { this.acting--; }
  }

  /* ---------- the table ---------- */

  offerButtons(): { change: Option | undefined; accept: Option | undefined } {
    const list = this.options();
    return { change: list.find((o) => /ButtonLeft/.test(o.where)), accept: list.find((o) => /ButtonRight/.test(o.where)) };
  }

  /** The hand as laid out on the cards page, with whether each card can be played now. */
  async cards(): Promise<CardInfo[]> {
    const buttons = this.options().filter((o) => HAND_CARD.test(o.where));
    const hand = this.state.progress?.hand ?? [];
    const out: CardInfo[] = [];
    for (const b of buttons) {
      const item = await this.link.get<{ ref: string } | null>(`${b.ref}.SkillData`);
      const c = hand.find((x) => x.me.ref === item?.ref);
      if (c) out.push({ ...(await this.cardInfo(c)), option: b, card: c });
    }
    return out;
  }

  /**
   * A card as the hand shows it. Its level follows how drunk the player is, up to the level souls have
   * unlocked, so level, text and requirement are the game's own current ones. A card turned face down
   * is nothing but that.
   */
  async cardInfo(c: Card): Promise<HandCard> {
    const ref = c.me.ref;
    if (c.down) return { id: 0, name: '盖着的牌', rank: 0, text: '背面朝上,不知道是哪张', need: '', cost: 0, passive: false, usable: true, why: '' };
    const lib = '=Default__BCS_SkillDataFunctionLibrary';
    const of = { WorldContextObject: '#PlayerController', SkillItem: ref };
    const [rank, need, cost, detail, can] = await Promise.all([
      this.link.call<{ ReturnValue: number }>(lib, 'GetEffectiveTrickRank', of).then((r) => r.ReturnValue),
      this.link.call<{ ReturnValue: number }>(lib, 'GetEffectiveTrickRequiredAlcohol', of).then((r) => r.ReturnValue),
      this.link.call<{ ReturnValue: number }>('#BCS_MainGameSubsystem', 'GetTrickUseCoinCost').then((r) => r.ReturnValue),
      this.link.get<{ playable: boolean; left: number; types: Array<{ k: number; ranks: Array<{ k: number; text: string }> }> }>(`${ref}{playable=bCanSelect,left=AutoRemoveRemainTurn,types=SkillDataMap[*]{k=.k,ranks=.v.RankDataMap[*]{k=.k,text=.v.SkillDescriptionMain}}}`),
      this.link.call<{ ReturnValue: boolean; OutReason: number }>('#BCS_MainGameSubsystem', 'CanUseTrick', { SkillItem: ref }),
    ]);
    const ranks = detail.types.flatMap((t) => t.ranks);
    const at = ranks.find((r) => r.k === rank) ?? ranks[0];
    const text = (at?.text ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, '');
    if (!detail.playable) return { id: c.id, name: c.name, rank: 0, text, need: '', cost: 0, passive: true, usable: false, why: `拿着就生效${detail.left > 0 ? `,还剩 ${detail.left} 回合` : ''}` };
    return { id: c.id, name: c.name, rank, text, need: need > 0 ? `醉酒度要到 ${need}` : '', cost, passive: false, usable: can.ReturnValue, why: can.ReturnValue ? '' : DENY[can.OutReason] ?? '现在用不了' };
  }

  duelButton(): Option | undefined { return this.options().find((o) => DUEL.test(o.where)); }

  /** Marks cards on the discard page by name and lets them go; cards named less often than needed leave it open. */
  async discard(names: string[]): Promise<string[]> {
    const need = discardCount(this.state.ui ?? []);
    const hand = this.options().filter((x) => HAND_CARD.test(x.where) && x.on);
    const chosen: Option[] = [];
    for (const name of names) {
      const o = chosen.length < need ? hand.find((x) => !chosen.includes(x) && x.label.includes(name)) : undefined;
      if (o) chosen.push(o);
    }
    // nothing is marked until every card is known: marking the same card again would take the mark back
    if (chosen.length < need) throw new Error(`要弃 ${need} 张,只说了 ${chosen.length} 张;手里是${hand.map((x) => `「${x.label}」`).join('')},一次写齐,同名的写几遍`);
    for (const o of chosen) await this.pressCard(o);
    if (!(await this.until(() => !!this.duelButton()?.on, 2500))) throw new Error('弃牌没有确认上');
    await this.press(this.duelButton()!);
    if (!(await this.until(() => !this.is('discard'), 5000, 300))) throw new Error('按了弃牌,但还停在弃牌页');
    return chosen.map((o) => o.label);
  }

  /** A card on the discard page changes nothing but its mark, so there is only the focus to check. */
  private async pressCard(o: Option): Promise<void> {
    this.acting++;
    try {
      for (let i = 0; i < 4; i++) {
        await this.link.call(o.ref, 'SetFocus');
        if (await this.until(() => this.state.focus === o.ref, 500)) return void (await this.link.key(VK.enter));
      }
      throw new Error(`「${o.label}」选不上`);
    } finally { this.acting--; }
  }

  /** Keys go to the scene again; after a menu closes they would still go to its last button. */
  private async focusScene(): Promise<void> {
    await this.link.call('=Default__WidgetBlueprintLibrary', 'SetFocusToGameViewport');
  }

  /** Highlights a thing of the scene and confirms it. */
  private async pickActor(ref: string, other?: string): Promise<void> {
    await this.focusScene();
    await this.link.call(SELECT, 'SetInputMode', { NewMode: 1 });
    // a confirm that came too early sticks to its glass until another one was highlighted
    if (other) {
      await this.link.call(SELECT, 'SetSelectedActor', { NewActor: other });
      await sleep(90);
    }
    await this.link.call(SELECT, 'SetSelectedActor', { NewActor: ref });
    await sleep(200);
    await this.link.key(VK.enter);
  }

  /**
   * Stops the spinning coin. The side facing up at that moment counts, so this is a matter of timing:
   * with a wish the key goes down a human reaction after that side came up. At full speed that is
   * luck; the slower coin of a higher card level can be hit.
   */
  async stopCoin(front: boolean | null): Promise<void> {
    this.acting++;
    try {
      const coin = this.state.coin;
      if (!coin) return;
      await this.focusScene();
      await sleep(700 + Math.random() * 900);
      const up = () => this.link.call<{ ReturnValue: boolean }>(coin, 'IsCurrentFront?').then((r) => r.ReturnValue);
      if (front !== null) {
        const end = Date.now() + 4000;
        let was = await up();
        while (Date.now() < end) {
          const now = await up();
          if (now === front && was !== front) break;
          was = now;
        }
        await sleep(170 + Math.random() * 90);
      }
      for (let i = 0; i < 5 && this.state.coin; i++) {
        await this.link.key(VK.enter);
        // it stands still for two seconds before the page goes
        if (await this.until(() => !this.state.coin, 3500)) return;
        await this.focusScene();
      }
    } finally { this.acting--; }
  }

  /** Highlights glass `n` (1 is the leftmost) and confirms it. */
  async pickGlass(n: number): Promise<void> {
    this.acting++;
    try {
      // the glasses are put down one after another
      let seen = '';
      await this.until(() => {
        const now = glasses(this.state).map((g) => g.ref).join();
        const same = now === seen && now !== '';
        seen = now;
        return same;
      }, 4000, 350);
      const list = glasses(this.state);
      const g = list.find((x) => x.n === n);
      if (!g) throw new Error(`没有第 ${n} 杯,桌上有 ${list.length} 杯`);
      if (this.is('target') && !g.aim) throw new Error(`第 ${n} 杯不能选`);
      if (g.mine) throw new Error(`第 ${n} 杯你已经拿了`);
      // the selection blinks off while the camera moves in, so only the glass itself tells it was taken;
      // a trick's target is not taken, but the page asking for it goes away
      const target = this.is('target');
      const gone = () => target && this.state.select !== null && !this.is('target');
      const taken = () => !!this.state.select?.glasses.find((x) => x.me?.ref === g.ref)?.by;
      for (const end = Date.now() + 14_000; Date.now() < end;) {
        // the game holds input back while it talks over the first glasses
        if (!(await this.until(() => this.state.locked === false && this.state.select?.on === true, 2500, 120))) {
          if (taken() || gone()) return;
          continue;
        }
        await this.pickActor(g.ref, list.find((x) => x.ref !== g.ref && (!target || x.aim))?.ref);
        if (await this.until(() => taken() || gone(), 500, target ? 250 : 0)) return;
      }
      throw new Error(`第 ${n} 杯选了没有反应`);
    } finally { this.acting--; }
  }

  /* ---------- walking the bar ---------- */

  async places(): Promise<Place[]> {
    const list = await this.link.get<Array<{ id: number; ref: { ref: string } | null; hidden: boolean; solid: boolean; at: Place['at']; data: { RequiredCoin: number; bIsSpendSearchCost: boolean; RewardEffects: unknown[] } }>>(
      '##BCS_InteractObject{id=InteractPointID,ref=~BCS_InteractObject,hidden=bHidden,solid=bActorEnableCollision,at=K2_GetActorLocation(),data=InteractPointData{RequiredCoin,bIsSpendSearchCost,RewardEffects}}');
    const hints = await this.link.get<Array<{ id: number; hint: boolean }>>('##BP_InteractObjectReward_C{id=InteractPointID,hint=bHintOutlineActive}').catch(() => []);
    const me = await this.where();
    // the bar, the back room and the toilet are separate rooms; each door has a side
    const inside = me.X < BACK_ROOM_X;
    const here = (p: { id: number; at: Place['at'] }) => Math.abs(p.at.Z - me.Z) < 250 && (p.at.X < BACK_ROOM_X || p.id === 26) === inside;
    this.room = list.filter(here).map((p) => ({ x: p.at.X, y: p.at.Y }));
    // walking up to the stool starts the first scene of a run, before anything in the bar can be used
    return list.filter((p) => p.ref && (p.solid || p.id === STOOL) && !p.hidden && here(p))
      .map((p) => ({ id: p.id, name: PLACES[p.id] ?? `${p.id} 号地点`, outlined: hints.some((h) => h.id === p.id && h.hint), ref: p.ref!.ref, at: p.at, costs: p.data.bIsSpendSearchCost && p.data.RewardEffects.length > 0 }));
  }

  private where(): Promise<{ X: number; Y: number; Z: number }> { return this.link.get(`${PLAYER}.K2_GetActorLocation()`); }

  /** Covers the whole room: the way behind the counter leads around its far end, past a gap 16 wide. */
  private async grid(from: { X: number; Y: number; Z: number }): Promise<Grid> {
    const step = 15;
    const margin = 300;
    const xs = [from.X, ...this.room.map((s) => s.x)];
    const ys = [from.Y, ...this.room.map((s) => s.y)];
    const x0 = Math.min(...xs) - margin;
    const y0 = Math.min(...ys) - margin;
    const cols = Math.ceil((Math.max(...xs) + margin - x0) / step) + 1;
    const rows = Math.ceil((Math.max(...ys) + margin - y0) / step) + 1;
    const g: Grid = { x0, y0, step, cols, rows, free: [] };
    const cells = await Promise.all(Array.from({ length: g.cols * g.rows }, (_, i) => {
      const p = { X: g.x0 + (i % g.cols) * step, Y: g.y0 + Math.floor(i / g.cols) * step, Z: from.Z + 4 };
      return this.link.call<{ ReturnValue: boolean }>('=Default__KismetSystemLibrary', 'CapsuleTraceSingle', { WorldContextObject: PLAYER, Start: p, End: { ...p, Z: p.Z + 1 }, Radius: 26, HalfHeight: 70, TraceChannel: 0, bTraceComplex: false, DrawDebugType: 0, bIgnoreSelf: true });
    }));
    g.free = cells.map((c) => !c.ReturnValue);
    return g;
  }

  private async face(to: { X: number; Y: number; Z: number }): Promise<{ far: number; at: { X: number; Y: number; Z: number } }> {
    const c = await this.where();
    const dx = to.X - c.X;
    const dy = to.Y - c.Y;
    const far = Math.hypot(dx, dy);
    await this.link.call('#PlayerController', 'SetControlRotation', { NewRotation: { Pitch: Math.atan2(to.Z - c.Z - 60, far) * 180 / Math.PI, Yaw: Math.atan2(dy, dx) * 180 / Math.PI, Roll: 0 } });
    return { far, at: c };
  }

  /** Walks up to a place, looks at it and uses it. */
  async use(p: Place): Promise<void> {
    this.acting++;
    let walking = false;
    const halt = async () => { if (walking) await this.link.key(VK.w, 'up'); walking = false; };
    const focused = () => this.link.get<boolean>(`${p.ref}.bIsFocused`);
    const end = Date.now() + 25_000;
    /** Along `way`, up to the place itself when `near`; false once walking has started a scene. */
    const walk = async (way: Spot[], z: number, near: boolean): Promise<boolean> => {
      const points = near ? [...way, { x: p.at.X, y: p.at.Y }] : way;
      for (let i = 0; i < points.length; i++) {
        const last = near && i === points.length - 1;
        const spot = { X: points[i]!.x, Y: points[i]!.y, Z: last ? p.at.Z : z + 50 };
        let prev = Infinity;
        let stuck = 0;
        for (;;) {
          const { far } = await this.face(spot);
          if (far < (last ? 60 : 28) || (last && await focused())) break;
          if (this.state.pawn && !/Search/.test(this.state.pawn.class)) return false;
          stuck = Math.abs(prev - far) < 1 && walking ? stuck + 1 : 0;
          prev = far;
          if (stuck > 8 || Date.now() > end) break;
          if (!walking) { await this.link.key(VK.w, 'down'); walking = true; }
          await sleep(30);
        }
      }
      await halt();
      return true;
    };
    /** Looks at the place and presses; true when something came of it. */
    const press = async (): Promise<boolean> => {
      for (let i = 0, pressed = 0; i < 12 && pressed < 5; i++) {
        await this.face(p.at);
        await sleep(90);
        if (this.screen !== 'search') return true;
        if (!(await focused())) continue;
        pressed++;
        await this.link.key(VK.e);
        if (await this.until(() => this.screen !== 'search' || (this.state.talk?.waiting ?? false) || banner(this.state) !== '', 1500)) return true;
      }
      return false;
    };
    try {
      await this.focusScene();
      const start = await this.where();
      const grid = await this.grid(start);
      const to = { x: p.at.X, y: p.at.Y };
      if (!(await walk(findWay(grid, { x: start.X, y: start.Y }, to) ?? [], start.Z, true)) || (await press())) return;
      // another thing can stand in the line of sight: the rabbit beside the back room's door
      for (const spot of (await focused()) ? [] : around(grid, to, 110)) {
        const at = await this.where();
        const way = findWay(grid, { x: at.X, y: at.Y }, spot);
        const goal = way?.at(-1);
        if (!goal || Math.hypot(goal.x - spot.x, goal.y - spot.y) > grid.step) continue;
        if (Date.now() > end) break;
        if (!(await walk(way!, start.Z, false)) || (await press())) return;
      }
      const { far } = await this.face(p.at);
      throw new Error(far > 160 ? `走不到「${p.name}」跟前` : `走到「${p.name}」跟前了,但没能用上它`);
    } finally {
      await halt().catch(() => undefined);
      this.acting--;
    }
  }
}
