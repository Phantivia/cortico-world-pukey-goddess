/**
 * PukeyWorld: PUKEY GODDESS SHOT TRICK / 酒鬼女神的酒诡 (Steam) as an event-driven World.
 *
 * What costs time on stream is the number of model rounds per turn, not the game. So one
 * `pukey_play` carries a whole turn (and the ones after it), lines and OK pages turn themselves,
 * and the numbers are reported the moment they show, while the drinking animation still runs.
 * `src/driver.ts` plays the inputs; this file owns the plan, the events and the tools.
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger, ToolDef, ToolOutcome, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import { nowIso } from 'cortico/core/util.ts';
import { PUKEY_ID, pukeyConfigGroup, type PukeyConfigSection } from './config.ts';
import { Driver, sleep, type HandCard, type KeyName } from './driver.ts';
import { GameLink, findInstalls, resolveExecutable, sweepBridgeFiles, type ExeProblem } from './link.ts';
import { parseNames, parseTurns, turnText, type Turn } from './plan.ts';
import { cardLine, drinksLine, drunkLine, glassesLine, handLines, headLine, optionNames, pageLines, ruleLines, searchLines, tableTexts, type Table } from './render.ts';
import { banner, discardCount, findOption, glasses, has, texts, type Screen } from './state.ts';
import { PUKEY_TOOL_DECLS } from './tools.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

type Args = Record<string, unknown>;
type Phase = 'off' | 'starting' | 'on' | 'stopping';
type Trigger = 'flush' | 'debounce' | 'piggyback';

export interface PukeyWorldOptions {
  cfg: PukeyConfigSection;
  timezone: string;
  /** `<data>/pukey-goddess`: the compiled implant and the separate save. */
  dir: string;
  persist: (patch: Partial<PukeyConfigSection>) => void;
}

const PHASE_ZH: Record<Phase, string> = { off: '未启动', starting: '启动中', on: '运行中', stopping: '关闭中' };
const PHASE_EN: Record<Phase, string> = { off: 'Off', starting: 'Starting', on: 'Running', stopping: 'Closing' };
const PROBLEM: Record<ExeProblem, string> = {
  empty: '还没有选择游戏程序。',
  missing: '找不到游戏程序。',
  directory: '选的是文件夹,要选里面的 PUKEY_GODDESS_SHOT_TRICK.exe。',
  'not-game': '要选 PUKEY_GODDESS_SHOT_TRICK.exe。',
};
const DECIDE: ReadonlySet<Screen> = new Set(['offer', 'cards', 'discard', 'target', 'glass', 'search', 'menu']);
const KEYS: readonly KeyName[] = ['enter', 'escape', 'up', 'down', 'left', 'right'];
const signed = (n: number) => (n > 0 ? `+${n}` : n === 0 ? '没变' : String(n));

/** The numbers of the previous look, for telling what changed. */
interface Seen { me: number; her: number; turn: number; round: number; level: number; hand: Set<string>; rules: string; result: '' | 'won' | 'lost' | 'draw' }

export class PukeyWorld implements World {
  readonly id = PUKEY_ID;
  private readonly cfg: PukeyConfigSection;
  private host: WorldHost | null = null;
  private log: Logger | null = null;
  private link: GameLink | null = null;
  private driver: Driver | null = null;
  private phase: Phase = 'off';
  private startTask: Promise<void> | null = null;
  private startError: string | null = null;
  private stopped = false;
  private loop: NodeJS.Timeout | null = null;
  private looking = false;
  private hidden = false;
  private pageSaid = '';
  private bannerSaid = '';

  private turns: Turn[] = [];
  private running = false;
  /** The turn being carried out, as it was planned. */
  private doing = '';
  /** Cards to let go when the hand overflows, in this order. */
  private discards: string[] = [];
  /** The round and turn whose glass has been taken. */
  private played = '';
  private playedAt = 0;
  /** Cards and rules the model has read in full since the last handoff. */
  private known = new Set<string>();
  /** What went on since the last event: how the plan fared, cards gained, rules changed. */
  private notes: string[] = [];
  /** Lines said since the last event. */
  private lines: string[] = [];
  private lineId = -1;
  private lineAt = 0;

  private screen: Screen = 'busy';
  private screenSince = 0;
  private reported = '';
  private reportedAt = 0;
  private pending = '';
  private pendingSince = 0;
  private reminded = 0;
  private drank: { me: number; her: number; turn: number; at: number } | null = null;
  private last: Seen | null = null;
  /** The round and result already told. */
  private decided = '';
  private bustAt = 0;
  private shot: { bytes: Uint8Array; at: string } | null = null;

  constructor(private readonly opts: PukeyWorldOptions) {
    this.cfg = opts.cfg;
  }

  /* ---------- lifecycle ---------- */

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.log = host.log;
    this.stopped = false;
    if (this.cfg.launchOnStart) void this.startGame('mount').catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.startTask) await this.startTask.catch(() => undefined);
    const link = this.detach();
    if (link) await link.close(this.cfg.closeOnStop && link.owned).catch(() => undefined);
    this.host = null;
  }

  private detach(): GameLink | null {
    const link = this.link;
    if (this.loop) clearInterval(this.loop);
    this.loop = null;
    this.driver?.stop();
    this.driver = null;
    this.link = null;
    this.phase = 'off';
    this.turns = [];
    return link;
  }

  private startGame(by: 'operator' | 'mount'): Promise<void> {
    if (this.phase === 'on') return Promise.resolve();
    if (this.startTask) return this.startTask;
    const exe = resolveExecutable(this.cfg.executable);
    if (!exe.ok) {
      this.startError = PROBLEM[exe.problem!];
      return Promise.reject(new Error(this.startError));
    }
    this.phase = 'starting';
    this.startError = null;
    this.startTask = this.launch(exe.path, by).finally(() => { this.startTask = null; });
    return this.startTask;
  }

  private async launch(executable: string, by: 'operator' | 'mount'): Promise<void> {
    const buildRoot = join(this.opts.dir, 'native');
    const link = new GameLink({
      watch: (changed) => this.driver?.update(changed),
      lost: (alive) => this.onLost(alive),
      log: (level, text) => (level === 'warn' ? this.log?.warn(text) : this.log?.info(text)),
    });
    this.link = link;
    try {
      await sweepBridgeFiles(buildRoot);
      await link.open({
        executable,
        buildRoot,
        profileDir: this.cfg.separateSave ? join(this.opts.dir, 'profile') : '',
        width: this.cfg.width,
        height: this.cfg.height,
        windowPosition: this.cfg.windowPosition,
        mute: this.cfg.mute,
      });
      const driver = new Driver(link, () => this.cfg, (text) => this.log?.warn(`page turning: ${text}`));
      this.driver = driver;
      await driver.start(12);
      if (this.cfg.language >= 0) await link.call('#BCS_UserSettingsSubsystem', 'SetLanguageByIndex', { Index: this.cfg.language });
    } catch (err) {
      this.detach();
      this.startError = (err as Error).message;
      await link.close(link.owned).catch(() => undefined);
      this.log?.warn('game start failed', { error: this.startError });
      throw err;
    }
    if (this.stopped) return;
    this.phase = 'on';
    this.last = null;
    this.reported = '';
    this.lines = [];
    this.notes = [by === 'operator' ? '用户在界面上启动了游戏。' : '游戏随 World 启动了。'];
    this.loop = setInterval(() => { void this.look(); }, 120);
  }

  private async stopGame(): Promise<void> {
    if (this.startTask) await this.startTask.catch(() => undefined);
    if (this.phase !== 'on') return;
    const link = this.detach();
    this.phase = 'stopping';
    try {
      await link?.close(true);
    } finally {
      this.phase = 'off';
      this.push('state', '用户在界面上关闭了游戏。', 'flush');
    }
  }

  private onLost(alive: boolean): void {
    if (this.phase !== 'on') return;
    this.detach();
    if (!this.stopped) this.push('state', alive ? '和游戏的连接断了,游戏还开着;用户在界面上重新启动之前玩不了。' : '游戏关掉了。', 'flush');
  }

  private push(type: string, text: string, trigger: Trigger): void {
    void this.host?.pushEvent({ type: `pukey.${type}`, ts: nowIso(this.opts.timezone), text, source: PUKEY_ID }, { trigger });
  }

  /* ---------- watching ---------- */

  /** What happened since the last report, to be put before a new one. */
  private takeNotes(): string[] {
    const out = this.notes.splice(0);
    if (this.lines.length) out.push(`对白:${this.lines.splice(0).map((l) => `「${l}」`).join('')}`);
    return out;
  }

  private async look(): Promise<void> {
    const d = this.driver;
    if (!d || this.looking) return;
    this.looking = true;
    try {
      const now = Date.now();
      if (d.state.minimized) {
        if (!this.hidden) this.push('state', '游戏窗口被最小化了,画面停着;你下一次操作时会把它放回来。', 'debounce');
        this.hidden = true;
        return;
      }
      this.hidden = false;
      const t = d.state.talk;
      if (t && t.id !== this.lineId && t.text.trim()) {
        this.lineId = t.id;
        this.lineAt = now;
        this.lines.push(t.text.replace(/\s+/g, ' ').trim());
      }
      this.follow(now);
      const screen = d.screen;
      if (screen !== this.screen) {
        this.log?.debug(`screen ${this.screen} -> ${screen}`);
        this.screen = screen;
        this.screenSince = now;
      }
      // a new offer opens a new turn; a table still waiting after this long never took the glass
      if (screen === 'offer' || (screen === 'glass' && now - this.playedAt > 7000)) this.played = '';
      if (screen === 'ok') {
        // these pages turn themselves; what a tutorial or a reward says is passed on
        const words = texts(d.state.ui ?? [], /^WB_(Tutorial|Reward|ItemGet)/).filter((w) => !/^OK$/i.test(w)).join(' ').replace(/\s+/g, ' ');
        if (words && words !== this.pageSaid && now - this.screenSince > 400) {
          this.pageSaid = words;
          this.notes.push(`游戏说明:${words}`);
        }
      }
      const words = banner(d.state);
      if (words && words !== this.bannerSaid) this.notes.push(`画面上写着:${words}`);
      this.bannerSaid = words;
      if (this.running || d.acting) return;
      if (screen === 'coin') void d.stopCoin(null).catch(() => undefined);
      else if (DECIDE.has(screen)) {
        if (now - this.screenSince < 280) return;
        if (this.turns.length && this.turnKey() !== this.played && (screen === 'offer' || screen === 'cards' || screen === 'glass')) void this.playTurn();
        else if (screen === 'discard' && this.discards.length) void this.dropCards();
        // the table stays as it was for a moment after the glass is taken
        else if (screen !== 'glass' || this.turnKey() !== this.played) await this.reportDecision(now);
      } else if (this.inScene() && this.lines.length >= 2 && now - this.lineAt > 1500) {
        // a scene is playing: its lines go out in small groups
        this.push('talk', this.takeNotes().join('\n'), 'debounce');
      }
    } catch (err) {
      this.log?.warn('reading the game failed', { error: (err as Error).message });
    } finally {
      this.looking = false;
    }
  }

  private turnKey(): string {
    const b = this.driver!.state.battle;
    return `${b?.round}/${b?.turn}`;
  }

  /** At the table her remarks wait for the next report; in a scene they are the content. */
  private inScene(): boolean {
    const s = this.driver!.state;
    if (this.drank) return false;
    return !this.atTable() || !!s.battle?.me?.out || !!s.battle?.her?.out || has(s.ui ?? [], /^WB_ComicEvent/);
  }

  private atTable(): boolean { return /Drinker/.test(this.driver!.state.pawn?.class ?? ''); }

  /** Numbers, cards, rules and results as they change. */
  private follow(now: number): void {
    const s = this.driver!.state;
    const b = s.battle;
    const p = s.progress;
    if (!b?.me || !b.her || !p) return;
    if (!this.atTable()) {
      this.last = null;
      return;
    }
    const cur: Seen = {
      me: b.me.now, her: b.her.now, turn: b.turn, round: b.round, level: p.level,
      hand: new Set(p.hand.map((c) => c.me.ref)),
      rules: b.rules.map((r) => r.id).join(),
      result: b.me.out && b.her.out ? 'draw' : b.me.out ? 'lost' : b.her.out ? 'won' : '',
    };
    const was = this.last;
    this.last = cur;
    if (!was) return;

    for (const c of p.hand) {
      if (was.hand.has(c.me.ref)) continue;
      void this.driver!.cardInfo(c).then((i) => { this.notes.push(`拿到一张酒诡:${cardLine(i, this.known)}`); }, () => undefined);
    }
    if (cur.rules !== was.rules) this.notes.push(...(b.rules.length ? ruleLines(s, this.known) : ['梵的规则没了。']));

    if (cur.round !== was.round || cur.level !== was.level) {
      this.drank = null;
      return;
    }
    // both gauges move about a second apart; one report covers them
    if ((cur.me !== was.me || cur.her !== was.her) && cur.me + cur.her > 0) this.drank ??= { me: was.me, her: was.her, turn: was.turn, at: now };
    const k = this.drank;
    if (k && ((cur.me !== k.me && cur.her !== k.her) || now - k.at > (cur.result ? 3500 : 2200) || cur.turn !== k.turn)) {
      this.drank = null;
      this.notes.push(`喝完了:你 ${signed(cur.me - k.me)},到 ${cur.me}/${b.me.max};梵 ${signed(cur.her - k.her)},到 ${cur.her}/${b.her.max}。`);
      // a trick that takes the pick away is still being carried out while its numbers come in
      const next = this.turns[this.running ? 1 : 0];
      if (!cur.result) this.push('drank', [...this.takeNotes(), next ? `接下来照安排:${turnText(next)}。` : ''].filter(Boolean).join('\n'), 'flush');
    }
    if (cur.result && !this.drank && now - (this.bustAt ||= now) > 300 && this.decided !== `${cur.round} ${cur.result}`) {
      this.decided = `${cur.round} ${cur.result}`;
      this.turns = [];
this.push('result', [...this.takeNotes(), this.verdict(cur.result, p.lp)].join('\n'), 'flush');
    }
    if (!cur.result) {
      this.decided = '';
      this.bustAt = 0;
    }
  }

  private verdict(result: Seen['result'], candles: number): string {
    if (result === 'draw') return '你和梵都吐了,平局。这一轮重新打。';
    if (result === 'won') return '梵喝过了头,吐了。这一轮你赢了!';
    return `你喝过了头,吐了。这一轮你输了。${candles > 0 ? `蜡烛还有 ${candles} 根,烧掉一根还能爬起来。` : '蜡烛一根也没有,今晚到此为止。'}`;
  }

  private async table(): Promise<Table> {
    const drinks = await this.link!.get<Array<{ name: string | null; strength: number; text: string; at: { X: number } }>>(
      '##BCS_Drink{name=DrinkData.DrinkName,strength=DrinkData.Alcohol,text=DrinkData.Description,at=K2_GetActorLocation()}');
    return {
      ...tableTexts(this.driver!.state),
      drinks: drinks.filter((x) => x.name).sort((a, b) => a.at.X - b.at.X).map((x) => ({ name: x.name!, strength: x.strength, text: x.text })),
    };
  }

  private hand(): Promise<HandCard[]> {
    const d = this.driver!;
    return Promise.all((d.state.progress?.hand ?? []).map((c) => d.cardInfo(c)));
  }

  /** The open decision, or what is going on, in full. */
  private async describe(): Promise<string[]> {
    const d = this.driver!;
    const s = d.state;
    const limit = s.progress?.handLimit ?? 0;
    const numbers = `${headLine(s)}。${drunkLine(s)}`;
    switch (d.screen) {
      case 'offer':
        return [numbers, drinksLine(await this.table()), ...ruleLines(s, this.known), ...handLines(await this.hand(), limit, this.known), '定这个回合。'];
      case 'cards':
        return [numbers, glassesLine(s), ...ruleLines(s, this.known), ...handLines(await this.hand(), limit, this.known), '用酒诡,或者直接选杯。'];
      case 'discard':
        return [numbers, `手牌超出上限,要弃 ${discardCount(s.ui ?? [])} 张。`, ...handLines(await this.hand(), limit, this.known), '用 pukey_choose 写弃哪张。'];
      case 'target':
        return [glassesLine(s), '这张酒诡要指定一杯:pukey_choose 写第几杯的数字。'];
      case 'glass':
        return [numbers, glassesLine(s), '选一杯喝。'];
      case 'search':
        return [headLine(s), ...searchLines(await d.places())];
      case 'menu':
      case 'ok':
        return [this.atTable() ? numbers : '', ...pageLines(s), this.turns.length ? `之后照安排:${this.turns.map(turnText).join(';')}。` : ''].filter(Boolean);
      case 'coin':
        return ['硬币在转。'];
      case 'keys':
        return ['台面上有钥匙,正在捡。'];
      case 'busy': {
        const skip = d.options().filter((o) => o.on);
        return [`正在演动画或对白。${drunkLine(s)}`, skip.length ? `可以选:${optionNames(skip)}` : ''].filter(Boolean);
      }
    }
  }

  /** Tells the decision open now from the one reported before. */
  private decisionKey(): string {
    const d = this.driver!;
    const s = d.state;
    const at = `${d.screen} ${s.battle?.round} ${s.battle?.turn}`;
    const table = glasses(s).map((g) => `${g.ref}${g.shown?.strength ?? '?'}`).join();
    switch (d.screen) {
      case 'offer': return `${at} ${tableTexts(s).bonus} ${s.progress?.coins}`;
      case 'discard':
      case 'cards': return `${at} ${s.progress?.hand.length} ${table}`;
      case 'target':
      case 'glass': return `${at} ${table}`;
      case 'search': return `${at} ${s.search?.left} ${s.progress?.coins} ${s.progress?.handLimit}`;
      default: return `menu ${s.menu?.ref} ${d.options().filter((o) => o.on).map((o) => o.label).join('|')}`;
    }
  }

  private async reportDecision(now: number): Promise<void> {
    const key = this.decisionKey();
    if (key !== this.reported) {
      // a page fades its buttons in one by one
      if (key !== this.pending) {
        this.pending = key;
        this.pendingSince = now;
      }
      if (now - this.pendingSince < (this.driver!.is('menu') ? 600 : 120)) return;
      this.markReported(key, now);
      this.push('choice', [...this.takeNotes(), ...(await this.describe())].filter(Boolean).join('\n'), 'flush');
      return;
    }
    const every = this.cfg.remindSec * 1000;
    if (every > 0 && this.reminded < 3 && now - this.reportedAt > every * (this.reminded + 1)) {
      this.reminded++;
      this.push('choice', ['还在等你决定。', ...(await this.describe())].filter(Boolean).join('\n'), 'flush');
    }
  }

  private markReported(key = this.decisionKey(), now = Date.now()): void {
    this.reported = key;
    this.reportedAt = now;
    this.reminded = 0;
  }

  /* ---------- playing a turn ---------- */

  /** Plays the first planned turn from whichever of its pages is open. */
  private async playTurn(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const d = this.driver!;
    const turn = this.turns[0]!;
    this.doing = turnText(turn);
    const key = this.turnKey();
    // the plan ends here and the open page is reported again, with the reason in front
    const stop = (why: string) => {
      this.turns = [];
      this.reported = '';
      if (why) this.notes.push(why);
    };
    try {
      if (d.screen === 'offer') {
        const { change, accept } = d.offerButtons();
        if (turn.drinks === 'change') {
          const price = Number(tableTexts(d.state).changeCost) || 0;
          if (!change?.on || price > (d.state.progress?.coins ?? 0)) return stop(price ? `换酒要 ${price} 金币,不够。` : '现在换不了酒。');
          await d.press(change);
          await d.until(() => d.screen === 'offer', 6000, 700);
          return stop('换了一批酒。');
        }
        if (!accept?.on) return stop('没有找到「就是它了」。');
        await d.press(accept);
        // the glasses show their numbers for a moment and are shuffled; with cards in hand their page follows
        const holding = (d.state.progress?.hand.length ?? 0) > 0;
        if (!holding || !(await d.until(() => d.is('cards'), 7000, 200))) await d.until(() => d.is('cards') || d.is('glass'), 12_000, 250);
      } else if (turn.drinks === 'change') return stop('酒已经定下来了,这个回合换不了。');

      // a trick that has more glasses drunk leaves its glasses for the pick at the end
      let picks: number[] = [];
      for (const trick of turn.tricks.splice(0)) {
        if (d.screen !== 'cards') return stop(`「${trick.card}」没用上:现在不能用酒诡。`);
        const cards = await d.cards();
        const wanted = trick.card.replace(/\s|Lv\.?\s*\d+|[「」]/gi, '');
        const c = cards.find((x) => x.name === wanted) ?? cards.find((x) => x.name.includes(wanted) || wanted.includes(x.name));
        if (!c) return stop(`手里没有「${trick.card}」这张能用的牌。`);
        if (!c.usable) return stop(`「${c.name}」现在用不了:${c.why}。`);
        const seen = new Set(glasses(d.state).filter((g) => g.shown).map((g) => g.ref));
        await d.press(c.option);
        const targets = [...trick.glasses];
        let aimed = false;
        // told the moment it leaves the hand, ahead of what it does; a card that lay face down is named by then
        let told = false;
        const tell = (played = !d.state.progress?.hand.some((x) => x.me.ref === c.card.me.ref)) => {
          if (played && !told) this.notes.push(`用了「${c.card.name}」${c.card.down ? '(刚才盖着的那张)' : ''}。`);
          told ||= played;
        };
        const over = () => this.turnKey() !== key || !this.atTable() || !!d.state.battle?.me?.out || !!d.state.battle?.her?.out;
        for (;;) {
          await d.until(() => {
            tell();
            return DECIDE.has(d.screen) || d.is('coin') || over();
          }, 45_000, 350);
          if (d.is('coin')) {
            await d.stopCoin(trick.want ? trick.want === 'water' : null);
            continue;
          }
          if (over() || !d.is('target')) break;
          // the glass just aimed at stays marked until the trick has run its course
          if (aimed && !targets.length && (await d.until(() => !d.is('target'), 5000, 200))) continue;
          const n = targets.shift();
          aimed = true;
          if (!n) return stop(`「${c.name}」要指定一杯。`);
          await d.pickGlass(n);
          await sleep(250);
        }
        tell(true);
        // some tricks take the pick away: the turn went by without one
        if (over()) {
          if (this.turns[0] === turn) this.turns.shift();
          return;
        }
        picks = targets;
        const found = glasses(d.state).filter((g) => g.shown && !seen.has(g.ref));
        if (found.length) this.notes.push(found.map((g) => `第 ${g.n} 杯是 ${g.shown!.name} ${g.shown!.strength}${g.times !== 1 ? `(×${g.times})` : ''}。`).join(''));
      }

      if (d.screen === 'offer') return stop('');
      if (turn.glass) picks = [turn.glass, ...picks.filter((n) => n !== turn.glass)];
      if (!picks.length) return stop('');
      if (d.screen === 'cards') {
        const duel = d.duelButton();
        if (!duel) return stop('没有找到「对决」。');
        await d.press(duel);
        await d.until(() => d.screen === 'glass', 12_000, 150);
      }
      if (d.screen !== 'glass') return stop('还没轮到选杯,先停下了。');
      for (const n of picks) {
        await d.pickGlass(n);
        this.notes.push(`你拿了第 ${n} 杯。`);
        // the table asks again when a trick has several glasses drunk
        if (!(await d.until(() => d.is('glass') && !d.state.locked && d.state.select?.on === true, 2500, 700))) break;
      }
      if (d.is('glass')) return stop('还要再选一杯。');
      this.played = this.turnKey();
      this.playedAt = Date.now();
      if (this.turns[0] === turn) this.turns.shift();
    } catch (err) {
      stop(`${(err as Error).message}。`);
    } finally {
      this.running = false;
    }
  }

  private async dropCards(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.doing = `弃掉${this.discards.map((n) => `「${n}」`).join('')}`;
    const names = this.discards;
    this.discards = [];
    try {
      const gone = await this.driver!.discard(names);
      for (const g of gone) names.splice(names.findIndex((n) => g.includes(n)), 1);
      this.discards = names;
      this.notes.push(`手牌满了,弃掉了${gone.map((n) => `「${n}」`).join('')}。`);
    } catch (err) {
      this.notes.push(`${(err as Error).message}。`);
      this.reported = '';
    } finally {
      this.running = false;
    }
  }

  /* ---------- tools ---------- */

  tools(): ToolDef[] {
    const run: Record<string, (a: Args) => Promise<string | ToolOutcome>> = {
      pukey_observe: () => this.toolObserve(),
      pukey_play: (a) => this.toolPlay(a),
      pukey_go: (a) => this.toolGo(a),
      pukey_choose: (a) => this.toolChoose(a),
      pukey_look: () => this.toolLook(),
      pukey_press: (a) => this.toolPress(a),
    };
    return PUKEY_TOOL_DECLS.map((decl) => ({ ...decl, handler: async (args) => { await this.unhide(); return run[decl.name]!(args); } }));
  }

  private async unhide(): Promise<void> {
    const d = this.driver;
    if (this.phase !== 'on' || !d?.state.minimized) return;
    await this.link!.request('restore');
    await d.until(() => !d.state.minimized && (d.state.ui?.length ?? 0) > 0, 4000, 300);
  }

  private need(): Driver {
    if (this.phase === 'on' && this.driver) return this.driver;
    throw new Error(this.phase === 'starting' ? '游戏正在启动,再等等' : '游戏没开,要由用户在界面上启动');
  }

  /** Waits for the page after an input and tells it as the tool's answer instead of an event. */
  private async outcome(ms = 9000): Promise<string> {
    const d = this.need();
    await sleep(350);
    await d.until(() => DECIDE.has(d.screen), ms, 450);
    if (DECIDE.has(d.screen)) this.markReported();
    return [...this.takeNotes(), ...(await this.describe())].filter(Boolean).join('\n');
  }

  private async toolObserve(): Promise<string> {
    const d = this.need();
    this.known.clear();
    // what the page asks for is being answered already
    if (this.running) return [drunkLine(d.state), this.busyLine()].filter(Boolean).join('\n');
    if (DECIDE.has(d.screen)) this.markReported();
    return [...this.takeNotes(), ...(await this.describe()), this.turns.length ? `已经排好:${this.turns.map(turnText).join(';')}。` : ''].filter(Boolean).join('\n');
  }

  private busyLine(): string {
    return `正在照安排做:${this.doing}。做完会告诉你。`;
  }

  private async toolPlay(a: Args): Promise<string> {
    const d = this.need();
    const turns = parseTurns(a.turns);
    if (d.screen === 'search') return ['还没坐下来喝。', ...searchLines(await d.places())].join('\n');
    this.turns = turns;
    this.discards = parseNames(a.discard);
    return `排好了:${turns.map(turnText).join(';')}。`;
  }

  private async toolGo(a: Args): Promise<string> {
    const d = this.need();
    if (d.screen !== 'search') return `现在不能走动。\n${(await this.describe()).join('\n')}`;
    const places = await d.places();
    const want = String(a.place ?? '').replace(/\s/g, '');
    const p = places.find((x) => x.name === want) ?? places.find((x) => want && (x.name.includes(want) || want.includes(x.name.replace(/\(.*/, ''))));
    if (!p) return `没有「${want}」。能去的:${places.map((x) => x.name).join('、')}。`;
    await d.use(p);
    const then = typeof a.then === 'string' ? a.then.trim() : '';
    if (!then) return `到了「${p.name}」。\n${await this.outcome()}`;
    // she may talk for a while before the options come up
    await d.until(() => d.screen !== 'search', 4000, 100);
    await d.until(() => DECIDE.has(d.screen), 40_000, 400);
    const o = d.is('menu') ? findOption(d.options().filter((x) => x.on), then) : null;
    if (!o) return `到了「${p.name}」,没有出现「${then}」这个选项。\n${await this.outcome()}`;
    const page = pageLines(d.state).slice(0, -1).join('\n');
    await d.press(o);
    return [`到了「${p.name}」。`, page, `选了「${o.label}」。`, await this.outcome(2500)].filter(Boolean).join('\n');
  }

  private async toolChoose(a: Args): Promise<string> {
    const d = this.need();
    if (this.running) return this.busyLine();
    const want = String(a.option ?? '').trim();
    const digit = /[1-9]/.exec(want);
    // the cards page has the glasses in view, and going on to one of them is a turn without a trick
    if (d.screen === 'cards' && /^第?\s*[1-9]\s*杯?$/.test(want)) {
      this.turns = [{ drinks: 'accept', tricks: [], glass: Number(digit![0]) }];
      return `排好了:${this.turns.map(turnText).join(';')}。`;
    }
    if (d.screen === 'target' || d.screen === 'glass') {
      const n = glasses(d.state).find((g) => g.label && want.includes(g.label))?.n ?? (digit ? Number(digit[0]) : 0);
      if (n) {
        await d.pickGlass(n);
        return this.outcome(3500);
      }
    }
    if (d.screen === 'discard') {
      const names = await d.discard(parseNames(want));
      return `弃掉了${names.map((n) => `「${n}」`).join('')}。\n${await this.outcome(3500)}`;
    }
    const list = d.options().filter((o) => o.on);
    const o = want ? findOption(list, want) : null;
    if (!o) return `没有「${want}」这个选项。现在有:${optionNames(list) || '无'}。`;
    const price = Number(/ (\d+)$/.exec(o.label)?.[1] ?? 0);
    const coins = d.state.progress?.coins ?? 0;
    if (price > coins) return `「${o.label}」要 ${price} 金币,现在只有 ${coins}。`;
    await d.press(o);
    return `选了「${o.label}」。\n${await this.outcome(3500)}`;
  }

  private async toolPress(a: Args): Promise<string> {
    const d = this.need();
    const key = KEYS.find((k) => k === a.key);
    if (!key) throw new Error(`key 只能是 ${KEYS.join('、')}`);
    await d.key(key);
    return this.outcome(1500);
  }

  private async toolLook(): Promise<ToolOutcome | string> {
    const s = this.need().state;
    const line = [headLine(s), drunkLine(s)].filter(Boolean).join('。');
    if (this.host?.modelFacts?.accepts('image/jpeg') === false) return `${line}\n当前模型不能看图;用 pukey_observe 看文字状态。`;
    const bytes = await this.link!.shot(this.cfg.pictureWidth);
    this.shot = { bytes, at: nowIso(this.opts.timezone) };
    return { text: line, blobs: [{ bytes, mime: 'image/jpeg', name: 'screen.jpg', fallbackText: '游戏画面' }] };
  }

  /* ---------- prompt and WebUI ---------- */

  private stateLine(): string {
    if (this.phase === 'off') return '游戏没开(由用户在界面上启动)';
    if (this.phase === 'starting') return '游戏正在启动';
    if (this.phase === 'stopping') return '游戏正在关闭';
    const s = this.driver?.state;
    return (s && [headLine(s), drunkLine(s)].filter(Boolean).join('。').replace(/。$/, '')) || '游戏已接上';
  }

  onHandoffEnded(): void {
    this.known.clear();
    this.reported = '';
  }

  envPromptVars(): Record<string, string> {
    return { 'pukey.state': this.stateLine() };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const en = language === 'en';
    const lamp = this.phase === 'on' ? 'online' : this.phase !== 'off' ? 'loading' : this.startError ? 'error' : 'offline';
    return {
      label: en ? 'PUKEY GODDESS' : '酒鬼女神的酒诡',
      lamps: [{ label: en ? 'Game' : '游戏', state: lamp, hint: this.phase === 'off' && this.startError ? this.startError : this.stateLine() }],
      badges: [{ label: en ? 'Game' : '游戏', value: en ? PHASE_EN[this.phase] : PHASE_ZH[this.phase], tone: this.phase === 'on' ? 'on' : 'plain' }],
      panels: [{
        id: 'start',
        title: en ? 'Quick start' : '快速启动',
        description: en ? 'Pick the game, start it, and see the latest picture sent to the model.' : '选择游戏程序、启动游戏,查看最近一张发给模型的画面。',
        getMethods: ['image'],
      }],
      invoke: (panel, method, args) => this.invoke(panel, method, args),
      config: [pukeyConfigGroup(language)],
      promptDocs: [{
        key: `worlds.${PUKEY_ID}.envPrompt`,
        title: en ? 'PUKEY GODDESS environment' : '酒鬼女神的酒诡 环境',
        description: en ? 'How a round goes and how the bot plays it.' : '一轮怎么打、怎么操作。',
        path: ENV_PROMPT_FILE,
        role: 'envPrompt',
        vars: [{ name: 'pukey.state', description: en ? 'Whether the game is on, and where it is' : '游戏开没开、打到哪一轮、双方醉酒度' }],
      }],
    };
  }

  private async invoke(panel: string, method: string, args: unknown[] = []): Promise<unknown> {
    if (panel !== 'start') throw new Error(`unknown panel ${panel}`);
    switch (method) {
      case 'state':
        return {
          phase: this.phase,
          error: this.phase === 'off' ? this.startError : null,
          executable: this.cfg.executable,
          check: resolveExecutable(this.cfg.executable),
          launchOnStart: this.cfg.launchOnStart,
          line: this.stateLine(),
          imageAt: this.shot?.at ?? null,
        };
      case 'set-executable': {
        const c = resolveExecutable(String(args[0] ?? ''));
        if (c.ok) this.opts.persist({ executable: c.path });
        return c;
      }
      case 'set-launch-on-start':
        this.opts.persist({ launchOnStart: args[0] === true });
        return { ok: true };
      case 'detect':
        return findInstalls();
      case 'start':
        await this.startGame('operator');
        return { ok: true };
      case 'stop':
        await this.stopGame();
        return { ok: true };
      case 'image':
        if (!this.shot) throw new Error('no image yet');
        return { $binary: { mime: 'image/jpeg', base64: Buffer.from(this.shot.bytes).toString('base64') } };
      default:
        throw new Error(`unknown method ${method}`);
    }
  }
}
