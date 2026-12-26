# `src/definition.ts`: cortico-world-pukey-goddess

> 此乃直播测试用的 World,和其他 Persona / 非直播场景的兼容性有待测试。

`cortico-world-pukey-goddess` exposes PUKEY GODDESS SHOT TRICK / 酒鬼女神的酒诡 (Steam app 4150720,
Unreal Engine 5.8, checked against version 1.0.2) as an event-driven World. The model drinks against
the demon, plays tricks, answers her rule changes, walks the bar between rounds and picks souls.

## Pace

The World is built around one measurement. On the two Buckshot Roulette streams (2026-10-06 and
10-18) a shot took 2.4 and 3.4 tool calls, 16–20 seconds apart, for a median of 38–40 seconds a shot
and a mean of 68; the tool itself answered in milliseconds. The time went into model rounds. So:

- `pukey_play` carries a whole turn (change the drinks, play tricks, pick a glass) and up to three
  turns after it. It ends the model's turn and is carried out by the World.
- Lines, tutorials, results and every page with nothing but an OK turn by themselves
  (`lineMs`, `charMs`, `voiceMs`, `okMs`). What they said goes along with the next event.
- `pukey.drank` is sent when the numbers change, with the drinking animation still running: about
  six seconds before the next drinks are on the table.
- `pukey_go` walks to a place, uses it and takes an option there in one call.
- Her remarks at the table do not wake the model; they ride along with the next event.

On the bench a planned turn takes 22 seconds, all of it the game's own animation. With a stand-in for
the model that thinks for ten seconds, turns planned together follow each other after 21–23 seconds
and turns planned one at a time after 40–48.

## Relationship with Cortico

An extension package for [Cortico](https://github.com/Pal-AI-Lab/Cortico):

```jsonc
"cortico": { "kind": "world", "api": 6, "webUiClient": "dist/webui.js", "describe": "describe.json" }
```

It imports the framework as `cortico/<path under src>`; the browser side (`src/webui/**`) only
`import type`s from `cortico/*`.

## Installation

```bash
corepack pnpm install
corepack pnpm build:webui
```

Then install it from the WebUI's extensions page with this directory's absolute path, and restart
the Cortico process. Windows only. The game is not part of this package; Steam must be running and
signed in. Pick `PUKEY_GODDESS_SHOT_TRICK.exe` on the Quick start tab and start the game there.

The first start compiles the implant (about 15 seconds) with Visual Studio 2022 Build Tools, C++
component. The result is kept per source version under `<data>/pukey-goddess/native`.

## Implant

`src/native/`, a DLL loaded into the game process. Nothing is written to the game folder.

- **Injector** (`injector.cpp`) starts the game suspended and without the foreground, loads the DLL,
  then lets the game run. A copy that is already running is attached to instead.
- **Reflection** (`ue.h`). The engine's name table, object table and `ProcessEvent` are found by
  their shape. Classes, properties and functions are looked up by name through Unreal's own
  reflection data, so an update of the game that moves offsets needs no rebuild. An update of the
  engine can: the layout constants are at the top of the file.
- **Server** (`implant.cpp`), JSON lines on a loopback port with a token, both in `bridge-<pid>.json`
  next to the DLL. It reads paths (`#BCS_MainGameSubsystem.Player.DrinkerStatus{now=AlcoholCurrent}`),
  calls functions, sends keys and clicks, captures the window and pushes watched paths when their
  value changes. Requests run inside the window procedure, on the game thread, between two frames.
- **Input.** While a World is attached, the real mouse and keyboard do not reach the game, the game
  neither moves nor clips the real cursor, and it keeps behaving as the active window. The World's
  input goes into the game's window procedure. The devices are handed back when the World leaves.
- **Foreground.** The game's own calls to come forward (`ShowWindow`, `SetForegroundWindow`,
  `SetActiveWindow`, `SetFocus`, and the default answer to `WM_ACTIVATE`) are answered without
  effect, at the start and later. A click on the window still activates it.
- **Separate save** (`separateSave`, on by default). The game writes its save to
  `LocalLow\AllianceArts`, reached from the local application data folder; the DLL answers that query
  with `<data>/pukey-goddess/profile`. A game started this way was seen to run without its Steam
  achievement backend, so it unlocks nothing on the signed-in account.

The implant knows nothing about the game. What to read and what it means is in TypeScript:
`src/state.ts` (watched paths, which decision is open, buttons and their labels), `src/driver.ts`
(inputs with a check that the game took them, page turning, walking), `src/world.ts` (plan, events,
tools).

## What the model is told

Only what the screen shows. The drink behind every glass is readable in memory; it is passed on only
while the number over that glass is showing. The upcoming draws and the souls behind places not
visited yet are not passed on either. Cards and rules are explained in full once, then named.

## Tools

- `pukey_observe`: the state as text
- `pukey_play`: one or several turns (`drinks`, `tricks`, `glass`; a trick takes `glasses`, the coin trick takes `want`), and which cards to let go when
  the hand overflows (`discard`)
- `pukey_go`: walk to a place in the bar and use it, optionally taking an option there (`then`)
- `pukey_choose`: an option on the open page
- `pukey_look`: a picture of the game
- `pukey_press`: confirm, escape, arrows

A plan stops, and the open page is reported with the reason, when a step cannot be done as written:
a card that is not in the hand or cannot be played, a trick that wants a glass the plan does not
name. Rule changes and pages with a choice interrupt a plan; it goes on after the answer.

Buttons that open a browser or delete the save are never offered.

## Events

| Type | When | Trigger |
|---|---|---|
| `pukey.choice` | a decision is open: new drinks, tricks, a glass, a discard, a walk in the bar, a page with options; again after `remindSec` without an action, three times at most | flush |
| `pukey.drank` | both gauges after a drink, what was said and gained since, what the plan does next | flush |
| `pukey.result` | somebody threw up | flush |
| `pukey.talk` | lines of a scene, a few at a time | debounce |
| `pukey.state` | the game went off, the connection broke, the window was minimized | flush / debounce |

A minimized window draws nothing and cannot be played; the next tool call restores it without
taking the focus.

## Known issues

- Inside the back room behind the bar, places are looked up as if the player still stood in the bar, so
  `pukey_go` cannot walk there and the door out is not listed.
- During an ending and its credits the state only says that a scene is playing.

## Development

```bash
corepack pnpm test
corepack pnpm typecheck
```

The tests cover reading the screen, plans, texts and the walk; they do not start the game.
