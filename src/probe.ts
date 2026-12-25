import { officialInterval, type Config, type Group, type Target } from "./config";

/** ある時点で取得した、鮮度の確認に使うファイルの情報 */
interface Snapshot {
  hash: string;
  size: number;
  /** リポジトリの生成時刻（epoch 秒） */
  time: number;
  etag?: string;
}

interface OfficialState {
  /** 確認に使った URL。設定で変わったら確認し直す */
  url: string;
  snapshot?: Snapshot;
  /** 最後に確認できた時刻 */
  okAt?: number;
  error?: string;
}

interface MirrorState {
  snapshot?: Snapshot;
  error?: string;
  /** 接続できなかった */
  down?: boolean;
}

export interface TargetState {
  official: OfficialState;
  /** ベース URL → 状態。URL を差し替えたら、確認し直すまで案内しない */
  mirrors: Record<string, MirrorState>;
}

/** リリース1つ分の状態。KV にはこの単位で保存する */
export interface GroupState {
  officialCheckedAt: number;
  mirrorsCheckedAt: number;
  targets: Record<string, TargetState>;
}

/**
 * fresh: 公式と一致 / stale: 公式と不一致 / down: 接続できない
 * error: 応答はあるが使えない（404 など） / unknown: まだ確認していない
 */
export type MirrorStatus = "fresh" | "stale" | "down" | "error" | "unknown";

/**
 * InRelease は最大で数百KBあるが、比べるのは生成日時を含む先頭だけでよい（ハッシュは apt に渡さない）。
 * ミラーへの負荷と、無料プランの CPU 時間（1回10ms）を抑えるため。
 */
const DEB_HEAD_BYTES = 4096;

/** repomd.xml や metalink は十数KB。壊れた、または悪意のあるサーバの巨大な応答は受け取らない */
const MAX_BODY_BYTES = 256 * 1024;

/** Workers が同時に応答を待てる接続は6本まで。超えた分は待たされ、タイムアウトの誤判定になる */
const MAX_CONNECTIONS = 6;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const officialSource = (t: Target) => t.officialMetalink ?? `${t.official}/${t.marker}`;

export function mirrorStatus(state: TargetState | undefined, url: string): MirrorStatus {
  const m = state?.mirrors[url];
  if (!m) return "unknown";
  if (m.down) return "down";
  if (m.error) return "error";
  const official = state.official.snapshot;
  if (!m.snapshot || !official) return "unknown";
  return m.snapshot.hash === official.hash ? "fresh" : "stale";
}

/** 確認が必要かどうか。needed は、今回の応答にハッシュが必要なリポジトリ。 */
export function due(
  cfg: Config,
  group: Group,
  state: GroupState | null,
  now: number,
  needed?: Target,
): { official: boolean; mirrors: boolean } {
  const hasMirrors = group.targets.some((t) => t.mirrors.length > 0);
  // ミラーのない apt のリリースは、公式を案内するだけなので何も確認しなくてよい
  if (group.type === "deb" && !hasMirrors) return { official: false, mirrors: false };
  if (!state) return { official: true, mirrors: hasMirrors };

  const mirrors =
    hasMirrors &&
    (now - state.mirrorsCheckedAt >= cfg.mirrorInterval ||
      group.targets.some((t) => t.mirrors.some((m) => !state.targets[t.key]?.mirrors[m.url])));
  const official =
    now - state.officialCheckedAt >= officialInterval(cfg, group) ||
    group.targets.some((t) => state.targets[t.key]?.official.url !== officialSource(t)) ||
    (needed !== undefined && !state.targets[needed.key]?.official.snapshot);
  return { official, mirrors };
}

/** 公式を確認した新しい状態を返す。設定から消えた対象やミラーは、ここで状態からも消える。 */
export async function checkOfficial(
  cfg: Config,
  group: Group,
  prev: GroupState | null,
  now: number,
  fetcher: Fetcher,
): Promise<{ state: GroupState; changed: boolean }> {
  const targets: GroupState["targets"] = {};
  let changed = false;
  await runLimited(group.targets, cfg.maxConnsPerHost, (t) => new URL(officialSource(t)).host, async (t) => {
    const url = officialSource(t);
    const old = prev?.targets[t.key];
    const known = old?.official.url === url ? old.official.snapshot : undefined;
    const result = await check(t, url, known, cfg.timeout, fetcher);
    if (result.kind === "ok" && result.snapshot.hash !== known?.hash) changed = true;
    targets[t.key] = {
      // 失敗しても、最後に取得できたハッシュは残して使い続ける
      official:
        result.kind === "ok"
          ? { url, snapshot: result.snapshot, okAt: now }
          : { url, snapshot: known, okAt: known && old?.official.okAt, error: result.error },
      mirrors: Object.fromEntries(t.mirrors.flatMap(({ url }) => (old?.mirrors[url] ? [[url, old.mirrors[url]]] : []))),
    };
  });
  return { state: { officialCheckedAt: now, mirrorsCheckedAt: prev?.mirrorsCheckedAt ?? 0, targets }, changed };
}

/** 全ミラーを確認した新しい状態を返す。state は checkOfficial が返したもの。 */
export async function checkMirrors(
  cfg: Config,
  group: Group,
  state: GroupState,
  now: number,
  fetcher: Fetcher,
): Promise<GroupState> {
  const targets = Object.fromEntries(
    Object.entries(state.targets).map(([key, s]): [string, TargetState] => [key, { ...s, mirrors: { ...s.mirrors } }]),
  );
  const tasks = group.targets.flatMap((target) => target.mirrors.map(({ url }) => ({ target, url })));
  const failedHosts = new Set<string>();
  const hostOf = (task: { url: string }) => new URL(task.url).host;

  await runLimited(tasks, cfg.maxConnsPerHost, hostOf, async (task) => {
    const mirrors = targets[task.target.key]!.mirrors;
    const known = mirrors[task.url]?.snapshot;
    // 接続できなかったホストには、この回はもう接続しない
    const result: Result = failedHosts.has(hostOf(task))
      ? { kind: "unreachable", error: "接続できないホスト" }
      : await check(task.target, `${task.url}/${task.target.marker}`, known, cfg.timeout, fetcher);
    if (result.kind === "ok") mirrors[task.url] = { snapshot: result.snapshot };
    else if (result.kind === "invalid") mirrors[task.url] = { error: result.error };
    else {
      failedHosts.add(hostOf(task));
      mirrors[task.url] = { snapshot: known, error: result.error, down: true };
    }
  });
  return { ...state, mirrorsCheckedAt: now, targets };
}

/** 別々に進んだ2つの状態から、公式・ミラーそれぞれの新しいほうを取る。 */
export function merge(a: GroupState | null, b: GroupState | null): GroupState | null {
  if (!a || !b) return a ?? b;
  const o = a.officialCheckedAt >= b.officialCheckedAt ? a : b;
  const m = a.mirrorsCheckedAt >= b.mirrorsCheckedAt ? a : b;
  return {
    officialCheckedAt: o.officialCheckedAt,
    mirrorsCheckedAt: m.mirrorsCheckedAt,
    targets: Object.fromEntries(
      Object.entries(o.targets).map(([key, s]) => [
        key,
        { official: s.official, mirrors: m.targets[key]?.mirrors ?? s.mirrors },
      ]),
    ),
  };
}

async function runLimited<T>(
  tasks: T[],
  perHost: number,
  hostOf: (task: T) => string,
  run: (task: T) => Promise<void>,
): Promise<void> {
  const queue = [...tasks];
  const active = new Map<string, number>();
  const running = new Set<Promise<void>>();
  while (queue.length > 0 || running.size > 0) {
    while (running.size < MAX_CONNECTIONS) {
      const i = queue.findIndex((t) => (active.get(hostOf(t)) ?? 0) < perHost);
      if (i < 0) break;
      const [task] = queue.splice(i, 1) as [T];
      const host = hostOf(task);
      active.set(host, (active.get(host) ?? 0) + 1);
      const p: Promise<void> = run(task).finally(() => {
        active.set(host, active.get(host)! - 1);
        running.delete(p);
      });
      running.add(p);
    }
    await Promise.race(running);
  }
}

type Result =
  | { kind: "ok"; snapshot: Snapshot }
  | { kind: "invalid"; error: string }
  | { kind: "unreachable"; error: string };

async function check(
  target: Target,
  url: string,
  known: Snapshot | undefined,
  timeout: number,
  fetcher: Fetcher,
): Promise<Result> {
  const headers: Record<string, string> = { "User-Agent": "mirror-compass" };
  if (known?.etag) headers["If-None-Match"] = known.etag;
  if (target.type === "deb") headers.Range = `bytes=0-${DEB_HEAD_BYTES - 1}`;
  try {
    const res = await fetcher(url, {
      headers,
      cache: "no-store",
      // 設定にない場所や http に誘導されないよう、リダイレクトには従わない
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
    if (res.status === 304 && known) return { kind: "ok", snapshot: known };
    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel();
      // Workers では、相手に接続できないと例外ではなく 520〜530 が返る
      const unreachable = res.status >= 520 && res.status <= 530;
      return { kind: unreachable ? "unreachable" : "invalid", error: `HTTP ${res.status}` };
    }
    const deb = target.type === "deb";
    // Range に対応していないサーバは全体を返すので、必要な分だけ読んで切る
    const { body, complete } = await readHead(res, deb ? DEB_HEAD_BYTES : MAX_BODY_BYTES);
    if (!deb && !complete) return { kind: "invalid", error: "応答が大きすぎる" };
    if (url === target.officialMetalink) {
      const snapshot = parseMetalink(new TextDecoder().decode(body));
      return snapshot ? { kind: "ok", snapshot } : { kind: "invalid", error: "想定と違う内容" };
    }
    const time = repositoryTime(target.type, body);
    if (time === null) return { kind: "invalid", error: "想定と違う内容" };
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
    const hash = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
    const etag = res.headers.get("ETag") ?? undefined;
    return { kind: "ok", snapshot: { hash, size: body.byteLength, time, etag } };
  } catch (e) {
    return { kind: "unreachable", error: e instanceof Error ? e.message : String(e) };
  }
}

/** 先頭から max バイトまで読み、残りは受け取らずに切る。 */
async function readHead(res: Response, max: number): Promise<{ body: Uint8Array; complete: boolean }> {
  const body = new Uint8Array(max);
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    const rest = max - size;
    body.set(value.subarray(0, rest), size);
    size += Math.min(value.length, rest);
    if (value.length > rest) {
      await reader.cancel();
      return { body, complete: false };
    }
  }
  return { body: body.slice(0, size), complete: true };
}

/** metalink から最新の repomd.xml の情報を取り出す。alternates（過去の版）は使わない。 */
export function parseMetalink(text: string): Snapshot | null {
  if (!text.includes("<metalink")) return null;
  const latest = text.replace(/<mm0:alternates>[\s\S]*?<\/mm0:alternates>/g, "");
  const hash = /<hash type="sha256">([0-9a-f]{64})</.exec(latest)?.[1];
  const size = /<size>(\d+)</.exec(latest)?.[1];
  const time = /<mm0:timestamp>(\d+)</.exec(latest)?.[1];
  return hash && size && time ? { hash, size: Number(size), time: Number(time) } : null;
}

/**
 * リポジトリの生成時刻を返す。repomd.xml / InRelease でなければ null。
 * 200 で返されたエラーページのハッシュを、正しいものとして扱わないための検査も兼ねる。
 */
export function repositoryTime(type: Target["type"], body: Uint8Array): number | null {
  const text = new TextDecoder().decode(body);
  if (type === "rpm") {
    if (!text.includes("<repomd")) return null;
    const times = Array.from(text.matchAll(/<timestamp>(\d+)/g), (m) => Number(m[1]));
    return times.length > 0 ? Math.max(...times) : null;
  }
  if (!text.startsWith("-----BEGIN PGP SIGNED MESSAGE-----")) return null;
  const ms = Date.parse(/^Date: *(.+)$/m.exec(text)?.[1] ?? "");
  return Number.isNaN(ms) ? null : ms / 1000;
}
