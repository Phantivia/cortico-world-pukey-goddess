/**
 * The connection to the game: builds the implant once per source version, starts the Steam copy
 * with the implant inside (or attaches to a copy that already runs it), and speaks the implant's
 * JSON lines over loopback. `src/native/implant.cpp` documents the operations.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const STEAM_APP_ID = '4150720';
const NAME = 'PUKEY_GODDESS_SHOT_TRICK';
export const GAME_IMAGE = `${NAME}-Win64-Shipping.exe`;
const NATIVE_DIR = fileURLToPath(new URL('./native/', import.meta.url));
const run = promisify(execFile);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A reference the implant gave out: `@address:index`. */
export type Ref = string;
export interface ObjectRef { ref: Ref; class: string; name: string }

/** One text or button on screen; x and y are the centre, all as fractions of the window. */
export interface UiNode {
  kind: 'text' | 'button';
  /** Widget names from the outermost screen down to the widget holding this node. */
  in: string;
  class: string;
  name: string;
  text?: string;
  on?: boolean;
  /** The widget a button belongs to. */
  ref?: Ref;
  /** What the button stands for when it has no text: the name of the card on it. */
  item?: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ExeProblem = 'empty' | 'missing' | 'directory' | 'not-game';

/** Accepts the install folder's launcher or the real program under Binaries; returns the latter. */
export function resolveExecutable(raw: string): { path: string; ok: boolean; problem: ExeProblem | null } {
  const path = raw.trim().replace(/^"+|"+$/g, '');
  if (!path) return { path, ok: false, problem: 'empty' };
  let st;
  try { st = statSync(path); } catch { return { path, ok: false, problem: 'missing' }; }
  if (st.isDirectory()) return { path, ok: false, problem: 'directory' };
  const file = basename(path).toLowerCase();
  if (file === GAME_IMAGE.toLowerCase()) return { path, ok: true, problem: null };
  if (file === `${NAME.toLowerCase()}.exe`) {
    const real = join(dirname(path), NAME, 'Binaries', 'Win64', GAME_IMAGE);
    return existsSync(real) ? { path: real, ok: true, problem: null } : { path, ok: false, problem: 'not-game' };
  }
  return { path, ok: false, problem: 'not-game' };
}

/** Steam installs in the usual library locations on every drive. */
export function findInstalls(): string[] {
  const found: string[] = [];
  const tails = ['Steam', 'SteamLibrary', 'Program Files (x86)\\Steam', 'Program Files\\Steam', 'Games\\Steam', 'Games\\SteamLibrary'];
  for (let c = 67; c <= 90; c++) {
    for (const tail of tails) {
      const p = `${String.fromCharCode(c)}:\\${tail}\\steamapps\\common\\${NAME}\\${NAME}.exe`;
      try { if (existsSync(p)) found.push(p); } catch { /* an unreadable drive */ }
    }
  }
  return found;
}

export interface LaunchOptions {
  executable: string;
  /** Folder the compiled implant is kept in, one subfolder per source version. */
  buildRoot: string;
  /** The game's saves and settings live here; empty uses the player's own. */
  profileDir: string;
  width: number;
  height: number;
  windowPosition: string;
  mute: boolean;
}

export interface LinkEvents {
  watch(changed: Record<string, unknown>): void;
  lost(gameAlive: boolean): void;
  log(level: 'info' | 'warn', text: string): void;
}

function sourceHash(): string {
  const hash = createHash('sha256');
  for (const name of readdirSync(NATIVE_DIR).filter((n) => /\.(cpp|h|cmd)$/.test(n)).sort()) hash.update(name).update(readFileSync(join(NATIVE_DIR, name)));
  return hash.digest('hex').slice(0, 16);
}

export async function ensureNative(buildRoot: string, log: (text: string) => void): Promise<string> {
  const dir = resolve(buildRoot, sourceHash());
  const done = () => existsSync(join(dir, 'pg-injector.exe')) && existsSync(join(dir, 'pg-implant.dll'));
  if (done()) return dir;
  if (existsSync(dir)) renameSync(dir, `${dir}.stale-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  log(`building the implant into ${dir}`);
  try {
    await run('cmd.exe', ['/d', '/c', join(NATIVE_DIR, 'build.cmd'), dir], { cwd: NATIVE_DIR, windowsHide: true, timeout: 300_000 });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    throw new Error(`植入件编译失败(需要 Visual Studio 2022 生成工具的 C++ 组件):${(e.stdout || e.stderr || e.message).trim().split(/\r?\n/).slice(-5).join(' | ')}`);
  }
  if (!done()) throw new Error('植入件编译完没有产出文件');
  return dir;
}

export async function findGame(): Promise<number | null> {
  const { stdout } = await run('tasklist.exe', ['/FI', `IMAGENAME eq ${GAME_IMAGE}`, '/FO', 'CSV', '/NH'], { windowsHide: true });
  const m = /^"[^"]*","(\d+)"/m.exec(stdout);
  return m ? Number(m[1]) : null;
}

export class GameLink {
  private socket: net.Socket | null = null;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, { done: (v: unknown) => void; fail: (e: Error) => void; timer: NodeJS.Timeout }>();
  private closing = false;
  pid = 0;
  /** This World started the running copy. */
  owned = false;

  constructor(private readonly on: LinkEvents) {}

  async open(opts: LaunchOptions): Promise<void> {
    const dir = await ensureNative(opts.buildRoot, (t) => this.on.log('info', t));
    const running = await findGame();
    const args = ['--dll', join(dir, 'pg-implant.dll')];
    if (running) args.push('--pid', String(running));
    else {
      const [x, y] = opts.windowPosition.split(',').map((v) => Number(v.trim()));
      const profile = opts.profileDir ? resolve(opts.profileDir) : '';
      if (profile) for (const d of ['Local', 'LocalLow']) mkdirSync(join(profile, d), { recursive: true });
      const line = [
        NAME,
        `-windowed -ResX=${opts.width} -ResY=${opts.height} -ForceRes`,
        Number.isFinite(x) && Number.isFinite(y) ? `-WinX=${x} -WinY=${y}` : '',
        opts.mute ? '-nosound' : '',
      ].filter(Boolean).join(' ');
      args.push('--start', opts.executable, '--args', line, '--env', `SteamAppId=${STEAM_APP_ID}`, '--env', `SteamGameId=${STEAM_APP_ID}`);
      if (profile) args.push('--env', `CORTICO_PG_PROFILE=${profile}`);
    }
    const { stdout } = await run(join(dir, 'pg-injector.exe'), args, { windowsHide: true, timeout: 90_000 }).catch((err: { stdout?: string; message: string }) => ({ stdout: err.stdout || JSON.stringify({ ok: false, error: err.message }) }));
    const result = JSON.parse(stdout.trim().split(/\r?\n/).pop() || '{}') as { ok?: boolean; pid?: number; error?: string };
    if (!result.ok || !result.pid) throw new Error(`游戏没能启动或接上:${result.error ?? stdout}`);
    this.pid = result.pid;
    this.owned = !running;
    const bridge = await this.bridgeFile(resolve(opts.buildRoot), result.pid);
    if (bridge.error) throw new Error(`植入件在这个游戏版本里没能工作:${bridge.error}`);
    await this.connect(bridge.port, bridge.token);
    await this.request('input', { own: true });
  }

  /** An implant from another build may already be inside a running game: its folder has the file. */
  private async bridgeFile(root: string, pid: number): Promise<{ port: number; token: string; error: string }> {
    const until = Date.now() + 90_000;
    while (Date.now() < until) {
      for (const d of readdirSync(root)) {
        const file = join(root, d, `bridge-${pid}.json`);
        if (!existsSync(file)) continue;
        try { return JSON.parse(readFileSync(file, 'utf8')); } catch { /* being written */ }
      }
      await sleep(250);
    }
    throw new Error('游戏启动后迟迟没有接上;确认 Steam 已登录,且游戏窗口已经出现');
  }

  private connect(port: number, token: string): Promise<void> {
    return new Promise((done, fail) => {
      const s = net.connect(port, '127.0.0.1');
      s.setEncoding('utf8');
      s.setNoDelay(true);
      const early = (e: Error) => fail(new Error(`连不上游戏里的植入件:${e.message}`));
      s.once('error', early);
      s.once('connect', () => s.write(`${JSON.stringify({ token })}\n`));
      s.on('data', (d: string) => {
        this.buffer += d;
        for (let i = this.buffer.indexOf('\n'); i >= 0; i = this.buffer.indexOf('\n')) {
          const line = this.buffer.slice(0, i);
          this.buffer = this.buffer.slice(i + 1);
          let m: { hello?: boolean; id?: number; ok?: boolean; value?: unknown; error?: string; watch?: Record<string, unknown> };
          try { m = JSON.parse(line); } catch { this.on.log('warn', `unreadable line from the implant: ${line.slice(0, 200)}`); continue; }
          if (m.hello) {
            this.socket = s;
            s.off('error', early);
            s.on('error', () => undefined);
            done();
          } else if (m.watch) this.on.watch(m.watch);
          else if (m.id) {
            const p = this.pending.get(m.id);
            if (!p) continue;
            this.pending.delete(m.id);
            clearTimeout(p.timer);
            if (m.ok) p.done(m.value);
            else p.fail(new Error(m.error ?? 'failed'));
          }
        }
      });
      s.once('close', () => {
        const was = this.socket === s;
        this.socket = null;
        for (const p of this.pending.values()) { clearTimeout(p.timer); p.fail(new Error('和游戏的连接断了')); }
        this.pending.clear();
        if (!was) return fail(new Error('植入件拒绝了连接'));
        if (!this.closing) setTimeout(() => void findGame().then((pid) => this.on.lost(pid === this.pid), () => this.on.lost(false)), 500);
      });
    });
  }

  request<T = unknown>(op: string, body: Record<string, unknown> = {}, timeoutMs = 8000): Promise<T> {
    const s = this.socket;
    if (!s) return Promise.reject(new Error('没有接上游戏'));
    const id = this.nextId++;
    return new Promise<T>((done, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        fail(new Error(`游戏没有回应(${op})`));
      }, timeoutMs);
      this.pending.set(id, { done: done as (v: unknown) => void, fail, timer });
      s.write(`${JSON.stringify({ id, op, ...body })}\n`);
    });
  }

  get<T = unknown>(path: string): Promise<T> { return this.request<T>('get', { path }); }
  call<T = Record<string, unknown>>(on: string, fn: string, args: Record<string, unknown> = {}): Promise<T> { return this.request<T>('call', { on, fn, args }); }
  key(vk: number, action: 'tap' | 'down' | 'up' = 'tap', ms = 60): Promise<unknown> { return this.request('key', { vk, action, ms }); }
  async shot(width: number, quality = 80): Promise<Uint8Array> { return Buffer.from(await this.request<string>('shot', { width, quality }, 15_000), 'base64'); }

  async close(quitGame: boolean): Promise<void> {
    this.closing = true;
    const pid = this.pid;
    this.socket?.end();
    this.socket = null;
    if (!quitGame || !pid) return;
    // Closing the window lets the game finish a save in progress.
    await run('taskkill.exe', ['/PID', String(pid)], { windowsHide: true }).catch(() => undefined);
    for (let i = 0; i < 40; i++) {
      if ((await findGame()) !== pid) return;
      await sleep(250);
    }
    await run('taskkill.exe', ['/PID', String(pid), '/F'], { windowsHide: true }).catch(() => undefined);
  }
}

/** Removes connection files of games that are gone. */
export async function sweepBridgeFiles(buildRoot: string): Promise<void> {
  const alive = await findGame().catch(() => null);
  if (!existsSync(buildRoot)) return;
  for (const d of readdirSync(buildRoot, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    for (const f of readdirSync(join(buildRoot, d.name))) {
      const m = /^bridge-(\d+)\.json$/.exec(f);
      if (m && Number(m[1]) !== alive) try { unlinkSync(join(buildRoot, d.name, f)); } catch { /* in use */ }
    }
  }
}
