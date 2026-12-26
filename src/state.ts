/** The watched part of the game, and what it means: which decision is open and which buttons count. */
import type { ObjectRef, UiNode } from './link.ts';

export interface Drinker { now: number; max: number; out: boolean }
export interface RawGlass {
  me: ObjectRef | null;
  drink: string | null;
  strength: number | null;
  /** The number over the glass is showing. `bIsKnownToPlayer` is not that: it is true for every glass. */
  open: boolean;
  times: number | null;
  label: string;
  /** A trick is asking for its target and this glass can be it. */
  aim: boolean;
  /** Who took it. */
  by: ObjectRef | null;
  at: { X: number; Y: number; Z: number };
}
export interface Card { me: ObjectRef; id: number; name: string; sealed: boolean; down: boolean }

export interface Watched {
  battle: { phase: number; turn: number; round: number; me: Drinker | null; her: Drinker | null; gauge: number; gaugeMax: number; rules: Array<{ id: number; name: string; text: string[][] }> } | null;
  progress: { level: number; coins: number; lp: number; maxLp: number; playerLevel: number; handLimit: number; hand: Card[] } | null;
  select: { on: boolean; glasses: RawGlass[]; others: Array<ObjectRef | null> } | null;
  search: { won: boolean; left: number; max: number; event: boolean } | null;
  talk: { text: string; id: number; waiting: boolean; voice: ObjectRef | null } | null;
  locked: boolean | null;
  /** The phase tags of the match, `Bacchus.MainGame.State.…`. */
  tags: string[] | null;
  /** What each running scene is at: the class of its current command. */
  scripts: Array<{ from: string | null; at: string | null }> | null;
  /** The coin of a trick is spinning. */
  coin: string | null;
  /** The card ticked on the difficulty page; 0 is the first. */
  difficulty: number | null;
  pawn: ObjectRef | null;
  menu: ObjectRef | null;
  /** The highlighted entry of the active menu. */
  focus: string | null;
  ui: UiNode[] | null;
  /** The window is minimized: the game draws nothing, and nothing on it can be read or pressed. */
  minimized: boolean | null;
}

const M = '#BCS_MainGameSubsystem';
const DRINKER = 'DrinkerStatus{now=AlcoholCurrent,max=AlcoholMax,out=bBusted}';

export const WATCH_PATHS: Record<keyof Watched, string> = {
  battle: `${M}{phase=CurrentPhase,turn=CurrentTurn,round=GetCurrentRoundNumber(),me=Player.${DRINKER},her=Bartender.${DRINKER},gauge=FamRuleGauge,gaugeMax=GetFamRuleGaugeMax(),rules=CurrentFamSkills[*]{id=SkillItemID,name=ItemName,text=SkillDataMap[*].v.RankDataMap[*].v.SkillDescriptionMain}}`,
  progress: '#BCS_PlayerProgressSubsystem{level=CurrentGameLevel,coins=CurrentCoins,lp=CurrentLP,maxLp=GetMaxLP(),playerLevel=CurrentPlayerLevel,handLimit=GetHandLimit(),hand=CurrentSkillItems[*]{me=~BCS_SkillItemDataAsset,id=SkillItemID,name=ItemName,sealed=bIsSealed,down=bIsFaceDown}}',
  select: '#BCS_ActorSelectionSubsystem{on=IsSelectionEnabled(),glasses=RegisteredActors[*].k~BCS_Glass{me=~BCS_Glass,drink=DrinkData.DrinkName,strength=DrinkData.Alcohol,open=bIsOpenedToPlayer,times=EffectToDrink.Multiplier,label=GlassLabel,by=SelectedBy,aim=WaitSelectForSkill,at=K2_GetActorLocation()},others=RegisteredActors[*].k}',
  search: '#BCS_SearchModeSubsystem{won=bIsWon,left=CurrentCanSearchCount,max=MaxSearchCount,event=bIsEventScene}',
  talk: '#BCS_DialogueSubsystem{text=CurrentDialogueRequest.Text,id=CurrentDialogueRequest.RequestID,waiting=IsWaitingForNext(),voice=CurrentDialogueVoice}',
  locked: '#BCS_InputLockSubsystem.IsInputLocked()',
  tags: `${M}.MainGameDirector.AbilitySystem.BP_GetOwnedGameplayTags().GameplayTags[*].TagName`,
  scripts: '#CBS_ScriptSubsystem.RunningInstances[*]{from=SourceAsset,at=CurrentCommand}',
  // the widget outlives its time on screen
  coin: '#WB_CoinFlip_C{me=~UserWidget,on=IsInViewport()}',
  difficulty: '#WB_DifficultySelect_C.GetSelectedDifficulty()',
  pawn: '#PlayerController.Pawn',
  menu: '#UINavPCComponent.ActiveWidget',
  focus: '#UINavPCComponent.ActiveWidget.CurrentComponent',
  ui: '!ui',
  minimized: '!minimized',
};

export function emptyState(): Watched {
  return { battle: null, progress: null, select: null, search: null, talk: null, locked: null, tags: null, scripts: null, coin: null, difficulty: null, pawn: null, menu: null, focus: null, ui: null, minimized: null };
}

/* ---------- widgets ---------- */

/** `WB_Choise_C_214748/NavButtonLeft` → `WB_Choise/NavButtonLeft`. */
export const place = (n: UiNode) => n.in.replace(/_C_\d+/g, '');
const root = (n: UiNode) => place(n).split('/')[0]!;

export interface Option { label: string; x: number; y: number; on: boolean; where: string; name: string; ref: string }

/** Buttons that are not a way forward: help marks, the pause menu's corner button, hand and status views. */
const SIDE = /TrickList_Card|Help|GameMenuOpen|StatusCheck|HandCheck|BottleNav|SoulTrickNav/;
/** Buttons that leave the game for a browser, or destroy the save. */
const NEVER = /Discord|Twitter|Issue|StreamGuide|DeleteSave/i;

const gap = (b: UiNode, t: UiNode) => Math.max(0, Math.abs(b.x - t.x) - b.w / 2) + Math.max(0, Math.abs(b.y - t.y) - b.h / 2);

/** The enabled buttons of the screen on top, named by the text on or next to them. */
export function options(ui: UiNode[], menu: ObjectRef | null): Option[] {
  const buttons = ui.filter((n) => n.kind === 'button' && !NEVER.test(`${n.in}/${n.name}`));
  const top = menu ? buttons.filter((b) => b.in.split('/').some((p) => p === menu.name)) : [];
  const pool = top.some((b) => b.on && !SIDE.test(b.in)) ? top : buttons;
  const texts = ui.filter((n) => n.kind === 'text' && n.text!.trim() && !/DialogueText/.test(n.in));
  const out: Option[] = [];
  for (const b of pool) {
    if (SIDE.test(`${b.in}/${b.name}`)) continue;
    const own = texts.filter((t) => t.in === b.in || t.in.startsWith(`${b.in}/`));
    const near = own.length ? own : texts.filter((t) => root(t) === root(b)).map((t) => ({ t, d: gap(b, t) })).filter((e) => e.d < 0.03).map((e) => e.t).sort((x, y) => x.y - y.y || x.x - y.x);
    const label = b.item ?? near.map((t) => t.text!.replace(/\s+/g, ' ').trim()).filter((v, i, a) => v !== '|' && a.indexOf(v) === i).join(' ').slice(0, 120);
    // an unlabelled button (a frame, an icon behind a dialog) is no option anyone could name
    if (!label && !/^(SkipButton|OkButton)$/.test(place(b).split('/').pop()!)) continue;
    out.push({ label: label || place(b).split('/').pop()!, x: b.x, y: b.y, on: b.on === true, where: place(b), name: b.name, ref: b.ref ?? '' });
  }
  return out.sort((a, b) => a.y - b.y || a.x - b.x);
}

export function findOption(list: Option[], wanted: string): Option | null {
  const w = wanted.replace(/\s+/g, '').toLowerCase();
  const key = (o: Option) => o.label.replace(/\s+/g, '').toLowerCase();
  return list.find((o) => key(o) === w) ?? list.find((o) => key(o).startsWith(w)) ?? list.find((o) => key(o).includes(w)) ?? null;
}

/** The two cards of the difficulty page are a pair of tick boxes. */
export function ticked(o: Option, difficulty: number | null): boolean {
  return difficulty !== null && o.where.endsWith(['/Card_Normal', '/Card_Hard'][difficulty] ?? '?');
}

/** How many cards the discard page still wants, from its "(0/1)". */
export function discardCount(ui: UiNode[]): number {
  const m = ui.map((n) => (DUEL.test(place(n)) ? /(\d+)\s*\/\s*(\d+)/.exec(n.text ?? '') : null)).find((x) => x);
  return m ? Number(m[2]) : 1;
}

const words = (ui: UiNode[], pattern: RegExp): UiNode[] =>
  ui.filter((n) => n.kind === 'text' && pattern.test(place(n)) && !/DialogueText/.test(n.in) && !/KeyGlyph/.test(n.name) && n.text?.trim())
    .sort((a, b) => a.y - b.y || a.x - b.x);

/** Texts of one screen in reading order, without the speech line and the key glyphs. */
export function texts(ui: UiNode[], pattern: RegExp): string[] {
  return words(ui, pattern).map((n) => n.text!.trim());
}

/** The same texts by the line they stand on: a table on a page is one widget per cell. */
export function textRows(ui: UiNode[], pattern: RegExp): string[][] {
  const rows: UiNode[][] = [];
  for (const n of words(ui, pattern)) {
    const row = rows.at(-1);
    if (row && n.y - row[0]!.y < Math.max(row[0]!.h, n.h) / 2) row.push(n);
    else rows.push([n]);
  }
  return rows.map((r) => r.sort((a, b) => a.x - b.x).map((n) => n.text!.trim()));
}

/** The words across the middle of the screen after using something that has no more to it, 「门锁上了。」. */
export const banner = (s: Watched): string => texts(s.ui ?? [], /^WB_MessageBlackBelt/).join(' ');

/* ---------- which decision is open ---------- */

export type Screen =
  /** Three drinks are offered: change them or go with them. */
  | 'offer'
  /** Tricks can be played, or the duel started. */
  | 'cards'
  /** A trick asks which glass it applies to. */
  | 'target'
  /** The hand is over its limit and cards have to go. */
  | 'discard'
  /** The glass to drink, or to answer a scene with. */
  | 'glass'
  /** A coin spins until a key stops it. */
  | 'coin'
  /** Keys lie on the counter to be picked up. */
  | 'keys'
  /** Free walk in the bar. */
  | 'search'
  /** Any other page with buttons. */
  | 'menu'
  /** A page with nothing but an OK. */
  | 'ok'
  /** An animation, a cutscene or a line of dialogue. */
  | 'busy';

/** Leaves the hand for the glasses. The same page without it shows a card just gained, or asks for a discard. */
export const DUEL = /BeforeStart.*ChoiseHandItem_Right/;

/** A card in hand. The page has a layout for every number of cards; on the one for six the first is plain `Card`. */
export const HAND_CARD = /BeforeStart.*\/Card(_\d+)?$/;

export const has = (ui: UiNode[], pattern: RegExp) => ui.some((n) => pattern.test(place(n)));

/** A scene stands at this command. */
export const waitsAt = (s: Watched, command: string) => (s.scripts ?? []).some((x) => x.at === command);

const tagged = (s: Watched, state: string) => (s.tags ?? []).includes(`Bacchus.MainGame.State.${state}`);

export function screenOf(s: Watched): Screen {
  const ui = s.ui ?? [];
  const opts = options(ui, s.menu).filter((o) => o.on && !/SkipButton|TrickCancel/.test(o.where));
  const ok = opts.length === 1 && /Ok(Button)?$|^OK$/i.test(`${opts[0]!.where}`) ? opts[0] : null;
  if (ok) return 'ok';
  if (has(ui, /^WB_(TutorialDialog|DifficultySelect|GameMenu|Setting|.*Confirm)/) && opts.length) return 'menu';
  if (s.coin) return 'coin';
  if (waitsAt(s, 'BCS_ChobiCommand_WaitPickKeyItems') && s.select?.on && s.select.others.some((o) => o && !/Glass/.test(o.class))) return 'keys';
  const table = s.select?.on ? s.select.glasses.filter((g) => g.me) : [];
  // the glasses are on the table long before they can be taken, and show their numbers until they are shuffled
  if (table.length && (tagged(s, 'PlayerSelectGlass') || waitsAt(s, 'BCS_ChobiCommand_WaitSelectGlass')) && has(ui, /SelectGlassGuide/)) return 'glass';
  // after the pick: one trick never takes its mark off the glasses
  if (table.some((g) => g.aim)) return 'target';
  if (ui.some((n) => n.name === 'DiscardMessageText')) return opts.some((o) => HAND_CARD.test(o.where)) ? 'discard' : 'busy';
  if (opts.some((o) => DUEL.test(o.where))) return 'cards';
  if (has(ui, /^WB_MainGame_DrinkDeckBonus/) && has(ui, /^WB_Choise/) && opts.length) return 'offer';
  // cards on their way in or out are buttons too
  if (opts.some((o) => !/BeforeStart/.test(o.where))) return 'menu';
  if (/Search/.test(s.pawn?.class ?? '') && !s.locked && has(ui, /GameMenuOpenButton/)) return 'search';
  return 'busy';
}

/** Glasses from left to right, numbered from 1, with only what the screen shows. */
export interface Glass { n: number; ref: string; shown: { name: string; strength: number } | null; times: number; label: string; mine: boolean; aim: boolean }

export function glasses(s: Watched): Glass[] {
  return (s.select?.glasses ?? []).filter((g) => g.me).sort((a, b) => a.at.X - b.at.X)
    .map((g, i) => ({ n: i + 1, ref: g.me!.ref, shown: g.open && g.drink !== null && g.strength !== null ? { name: g.drink, strength: g.strength } : null, times: g.times ?? 1, label: g.label, mine: /Player/.test(g.by?.class ?? ''), aim: g.aim }));
}
