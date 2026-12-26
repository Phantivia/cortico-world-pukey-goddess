/** Config section `worlds.pukey-goddess`, defaults and the WebUI config group. */
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { WorldSection } from 'cortico/world.ts';

export const PUKEY_ID = 'pukey-goddess';

export interface PukeyConfigSection extends WorldSection {
  /** `PUKEY_GODDESS_SHOT_TRICK.exe` of the Steam install; surrounding double quotes are stripped. */
  executable: string;
  /** Start the game when the World mounts; otherwise only the WebUI button starts it. */
  launchOnStart: boolean;
  /** Close a game the World launched when the World stops. */
  closeOnStop: boolean;
  /** Saves and settings in the deployment's data folder; off uses the player's own save. */
  separateSave: boolean;
  width: number;
  height: number;
  /** Window position `x,y` in desktop pixels; empty leaves it where Windows puts it. */
  windowPosition: string;
  mute: boolean;
  /** Game language by the order of its own list, 0 English, 2 Simplified Chinese; -1 keeps the game's setting. */
  language: number;
  /** How long a line of dialogue stays after it is fully shown: a base and a share per character. */
  lineMs: number;
  charMs: number;
  /** Longest time a line waits for its voice to finish. */
  voiceMs: number;
  /** How long a page with nothing but an OK stays. */
  okMs: number;
  /** Skip the opening movie that plays each time the game starts. */
  skipOpening: boolean;
  /** An open decision is reported again after this many seconds without an action; 0 never. */
  remindSec: number;
  pictureWidth: number;
}

export const PUKEY_DEFAULTS: PukeyConfigSection = {
  enabled: false,
  executable: '',
  launchOnStart: false,
  closeOnStop: true,
  separateSave: true,
  width: 1280,
  height: 720,
  windowPosition: '',
  mute: false,
  language: 2,
  lineMs: 500,
  charMs: 45,
  voiceMs: 5000,
  okMs: 2200,
  skipOpening: true,
  remindSec: 45,
  pictureWidth: 960,
};

const K = `worlds.${PUKEY_ID}`;

export function pukeyConfigGroup(language?: string): ConfigGroup {
  const t = (zh: string, en: string) => (language === 'en' ? en : zh);
  return {
    id: `world:${PUKEY_ID}`,
    owner: `world:${PUKEY_ID}`,
    schema: {
      type: 'object',
      title: t('酒鬼女神的酒诡', 'PUKEY GODDESS SHOT TRICK'),
      properties: {
        [`${K}.executable`]: { type: 'string', title: t('游戏程序', 'Game executable'), description: t('Steam 库里 PUKEY_GODDESS_SHOT_TRICK.exe 的完整路径。', 'Full path to PUKEY_GODDESS_SHOT_TRICK.exe in the Steam library.'), 'x-hot': true },
        [`${K}.launchOnStart`]: { type: 'boolean', title: t('挂载时启动游戏', 'Start the game on mount'), description: t('关闭时在「快速启动」页签里启动游戏。', 'Off: the game starts from the Quick start tab.'), 'x-hot': false },
        [`${K}.closeOnStop`]: { type: 'boolean', title: t('停用时关闭游戏', 'Close the game on stop'), 'x-hot': true },
        [`${K}.separateSave`]: { type: 'boolean', title: t('使用单独的存档', 'Separate save'), description: t('存档和设置放在部署的数据目录里;关闭时用你自己的存档。下次启动游戏生效。', 'Saves and settings live in the deployment\'s data folder; off uses your own save. Applies at the next start of the game.'), 'x-hot': true },
        [`${K}.width`]: { type: 'integer', title: t('窗口宽', 'Window width'), minimum: 960, maximum: 3840, 'x-suffix': 'px', 'x-hot': true },
        [`${K}.height`]: { type: 'integer', title: t('窗口高', 'Window height'), minimum: 540, maximum: 2160, 'x-suffix': 'px', 'x-hot': true },
        [`${K}.windowPosition`]: { type: 'string', title: t('窗口位置', 'Window position'), description: t('桌面像素「x,y」;留空由系统决定。', '"x,y" in desktop pixels; empty leaves it to Windows.'), 'x-hot': true },
        [`${K}.mute`]: { type: 'boolean', title: t('游戏静音', 'Mute the game'), 'x-hot': true },
        [`${K}.language`]: { type: 'integer', title: t('游戏语言', 'Game language'), description: t('按游戏语言列表的顺序:0 英语、1 日语、2 简体中文、3 繁体中文;-1 用游戏自己的设置。', 'By the order of the game\'s list: 0 English, 1 Japanese, 2 Simplified Chinese, 3 Traditional Chinese; -1 keeps the game\'s setting.'), minimum: -1, maximum: 14, 'x-hot': true },
        [`${K}.lineMs`]: { type: 'integer', title: t('对白停留', 'Dialogue dwell'), description: t('一句话显示完后停多久再翻页。', 'How long a finished line stays before it is turned.'), minimum: 0, maximum: 10000, 'x-suffix': 'ms', 'x-hot': true },
        [`${K}.charMs`]: { type: 'integer', title: t('对白停留(每字)', 'Dialogue dwell per character'), minimum: 0, maximum: 400, 'x-suffix': 'ms', 'x-hot': true },
        [`${K}.voiceMs`]: { type: 'integer', title: t('最多等配音', 'Longest wait for the voice'), minimum: 0, maximum: 30000, 'x-suffix': 'ms', 'x-hot': true },
        [`${K}.okMs`]: { type: 'integer', title: t('确认页停留', 'OK page dwell'), description: t('只有一个 OK 的页面停多久后自动点掉。', 'How long a page with nothing but an OK stays before it is confirmed.'), minimum: 0, maximum: 20000, 'x-suffix': 'ms', 'x-hot': true },
        [`${K}.skipOpening`]: { type: 'boolean', title: t('跳过开场动画', 'Skip the opening movie'), 'x-hot': true },
        [`${K}.remindSec`]: { type: 'integer', title: t('催促间隔', 'Reminder'), description: t('轮到 Coo 决定却一直没有动作时,隔多久再提醒一次;0 不提醒。', 'An open decision without an action is reported again after this long; 0 never.'), minimum: 0, maximum: 600, 'x-suffix': 's', 'x-hot': true },
        [`${K}.pictureWidth`]: { type: 'integer', title: t('画面截图宽度', 'Screen picture width'), minimum: 480, maximum: 1920, 'x-suffix': 'px', 'x-hot': true },
      },
    },
  };
}
