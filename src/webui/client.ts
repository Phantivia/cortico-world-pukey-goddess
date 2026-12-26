/**
 * WebUI panel `start` (快速启动): choose the game executable, start or close the game, and the
 * latest picture sent to the model. The browser side imports no Node module.
 */
import type { WebUiClientBundle, WebUiPanel, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';

interface ExeCheck {
  path: string;
  ok: boolean;
  problem: 'empty' | 'missing' | 'directory' | 'not-game' | null;
}

interface StartState {
  phase: 'off' | 'starting' | 'on' | 'stopping';
  error: string | null;
  executable: string;
  check: ExeCheck;
  launchOnStart: boolean;
  line: string;
  imageAt: string | null;
}

const TEXT = {
  zh: {
    exeTitle: '游戏程序',
    exeDesc: '选择 Steam 版《酒鬼女神的酒诡》的 PUKEY_GODDESS_SHOT_TRICK.exe。',
    pick: '选择文件',
    detect: '自动查找',
    detecting: '正在查找…',
    pathPlaceholder: '粘贴 PUKEY_GODDESS_SHOT_TRICK.exe 的完整路径后按回车',
    ok: '可以使用',
    problems: { empty: '还没有选择游戏程序', missing: '找不到这个文件', directory: '选的是文件夹，要选里面的 PUKEY_GODDESS_SHOT_TRICK.exe', 'not-game': '要选 PUKEY_GODDESS_SHOT_TRICK.exe' },
    none: '没找到，用「选择文件」手动指定',
    use: '使用',
    current: '当前',
    colPath: '位置',
    gameTitle: '游戏',
    gameDesc: '点「启动游戏」后由 World 启动并接上;需要 Steam 已登录。第一次启动要先编译植入件,约一分钟。游戏开着的时候,这个窗口不接收你的鼠标和键盘。',
    start: '启动游戏',
    close: '关闭游戏',
    closeConfirm: '关闭游戏？',
    closeBody: '游戏在每轮结束和搜到灵魂时自己存档;没打完的一轮要从头来。',
    launchOnStart: '挂载时启动游戏',
    saved: '已保存',
    phase: { off: '未启动', starting: '启动中', on: '运行中', stopping: '关闭中' } as Record<string, string>,
    imageTitle: '最近发给模型的画面',
    noImage: '还没有画面',
  },
  en: {
    exeTitle: 'Game executable',
    exeDesc: 'Choose "PUKEY_GODDESS_SHOT_TRICK.exe" of the Steam install.',
    pick: 'Choose file',
    detect: 'Find automatically',
    detecting: 'Looking…',
    pathPlaceholder: 'Paste the full path to PUKEY_GODDESS_SHOT_TRICK.exe and press Enter',
    ok: 'Ready to use',
    problems: { empty: 'No executable chosen yet', missing: 'File not found', directory: 'That is a folder; choose PUKEY_GODDESS_SHOT_TRICK.exe inside it', 'not-game': 'Choose PUKEY_GODDESS_SHOT_TRICK.exe' },
    none: 'Nothing found; use "Choose file"',
    use: 'Use',
    current: 'Current',
    colPath: 'Location',
    gameTitle: 'Game',
    gameDesc: '"Start game" launches the game and connects to it; Steam must be signed in. The first start compiles the implant, about a minute. While the game runs, its window does not take your mouse and keyboard.',
    start: 'Start game',
    close: 'Close game',
    closeConfirm: 'Close the game?',
    closeBody: 'The game saves after each round and each soul; an unfinished round starts over.',
    launchOnStart: 'Start the game on mount',
    saved: 'Saved',
    phase: { off: 'Off', starting: 'Starting', on: 'Running', stopping: 'Closing' } as Record<string, string>,
    imageTitle: 'Latest picture sent to the model',
    noImage: 'No picture yet',
  },
};

const startPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const { ui, root } = ctx;
    const t = ctx.language === 'en' ? TEXT.en : TEXT.zh;
    let state: StartState | null = null;

    const exeCard = ui.sheet({ title: t.exeTitle, desc: t.exeDesc });
    root.appendChild(exeCard.el);
    const pathInput = ui.input({ cls: 'mono', placeholder: t.pathPlaceholder, onCommit: (v) => void setExecutable(v) });
    const pickBtn = ui.button(t.pick, { onClick: () => void pick() });
    const detectBtn = ui.button(t.detect, { onClick: () => void detect() });
    const pathBar = ui.rowbar();
    pathInput.style.flex = '1';
    pathBar.append(pathInput, pickBtn, detectBtn);
    const checkLine = ui.msgline();
    const foundTable = ui.table({ head: [t.colPath, ''] });
    foundTable.el.hidden = true;
    exeCard.body.append(pathBar, checkLine, foundTable.el);

    const gameCard = ui.sheet({ title: t.gameTitle, desc: t.gameDesc });
    root.appendChild(gameCard.el);
    const bar = ui.rowbar();
    const phaseSlot = ui.h('span');
    const statusText = ui.h('span');
    const startBtn = ui.button(t.start, { variant: 'primary', onClick: () => void start() });
    const closeBtn = ui.button(t.close, { variant: 'danger', onClick: () => void close() });
    bar.append(phaseSlot, statusText, ui.h('span', 'grow'), startBtn, closeBtn);
    const launchBox = ui.checkbox(t.launchOnStart, {
      onChange: (v) => void ctx.invoke('set-launch-on-start', [v]).then(() => ui.toast(t.saved, 'ok'), (e: unknown) => ui.toast(String(e), 'bad')),
    });
    const errLine = ui.msgline('', true);
    gameCard.body.append(bar, launchBox.el, errLine);

    const imgCard = ui.sheet({ title: t.imageTitle });
    root.appendChild(imgCard.el);
    const imgNote = ui.msgline(t.noImage);
    const img = ui.h('img');
    img.alt = t.imageTitle;
    img.style.maxWidth = '100%';
    img.style.cursor = 'zoom-in';
    img.hidden = true;
    img.addEventListener('click', () => ui.lightbox(img.src, t.imageTitle), { signal: ctx.signal });
    imgCard.body.append(imgNote, img);

    let url: string | null = null;
    let shownAt: string | null = null;
    let editing = false;
    pathInput.addEventListener('focus', () => { editing = true; }, { signal: ctx.signal });
    pathInput.addEventListener('blur', () => { editing = false; }, { signal: ctx.signal });
    ctx.own({ dispose: () => { if (url) URL.revokeObjectURL(url); } });

    const showCheck = (c: ExeCheck) => {
      checkLine.textContent = c.ok ? t.ok : c.problem ? t.problems[c.problem] : '';
      checkLine.classList.toggle('bad', !c.ok);
    };

    const setExecutable = async (path: string) => {
      if (!path.trim()) return;
      const c = await ctx.invoke<ExeCheck>('set-executable', [path]);
      showCheck(c);
      if (c.ok) ui.toast(t.saved, 'ok');
      await load();
    };

    const pick = async () => {
      const path = await ctx.pickPath({ kind: 'file', title: t.exeDesc, extensions: ['.exe'], currentPath: state?.executable || undefined });
      if (path) await setExecutable(path);
    };

    const detect = async () => {
      const hold = ui.disable(detectBtn, pickBtn);
      foundTable.el.hidden = false;
      foundTable.clear(t.detecting);
      try {
        const found = await ctx.invoke<string[]>('detect');
        foundTable.clear(found.length ? undefined : t.none);
        for (const path of found) {
          const current = (state?.executable ?? '').toLowerCase() === path.toLowerCase();
          foundTable.addRow([{ text: path, cls: 'mono' }, current ? ui.pill(t.current, 'on') : ui.button(t.use, { size: 'sm', onClick: () => void setExecutable(path) })]);
        }
      } catch (e) {
        foundTable.clear(String(e));
      } finally {
        hold.dispose();
      }
    };

    const start = async () => {
      errLine.textContent = '';
      const hold = ui.disable(startBtn, closeBtn);
      try {
        const p = ctx.invoke('start');
        await load();
        await p;
      } catch (e) {
        errLine.textContent = String(e);
      } finally {
        hold.dispose();
        await load();
      }
    };

    const close = async () => {
      if (!(await ui.confirm({ title: t.closeConfirm, body: t.closeBody, danger: true }))) return;
      const hold = ui.disable(startBtn, closeBtn);
      try {
        await ctx.invoke('stop');
      } catch (e) {
        errLine.textContent = String(e);
      } finally {
        hold.dispose();
        await load();
      }
    };

    const load = async () => {
      const s = await ctx.invoke<StartState>('state');
      state = s;
      if (!editing) pathInput.value = s.executable;
      showCheck(s.check);
      phaseSlot.replaceChildren(ui.pill(t.phase[s.phase] ?? s.phase, s.phase === 'on' ? 'on' : 'plain'));
      statusText.textContent = s.phase === 'on' ? s.line : '';
      startBtn.disabled = s.phase !== 'off' || !s.check.ok;
      closeBtn.disabled = s.phase !== 'on';
      launchBox.setChecked(s.launchOnStart);
      if (s.error && s.phase === 'off') errLine.textContent = s.error;
      else if (s.phase !== 'off') errLine.textContent = '';
      if (s.imageAt && s.imageAt !== shownAt) {
        shownAt = s.imageAt;
        const blob = await ctx.invokeBinary('image');
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(blob);
        img.src = url;
        img.hidden = false;
        imgNote.textContent = new Date(s.imageAt).toLocaleTimeString();
      }
    };

    ctx.interval(() => { void load().catch((e: unknown) => { errLine.textContent = String(e); }); }, 2000);
    void load().catch((e: unknown) => { errLine.textContent = String(e); });
  },
};

const bundle: WebUiClientBundle = { panels: { start: startPanel } };

export default bundle;
