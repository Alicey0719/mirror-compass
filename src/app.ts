import { Hono } from "hono";
import type { Config, Group, Target } from "./config";
import { checkMirrors, checkOfficial, due, merge, mirrorStatus, type Fetcher, type GroupState } from "./probe";
import { renderMetalink, renderMirrorlist } from "./render";

export interface Env {
  STATE: KVNamespace;
  /** /status を見るためのトークン。未設定なら /status は使えない */
  STATUS_TOKEN?: string;
}

/** 応答後の処理が打ち切られるまでの時間。これを過ぎたら、終わっていなくてもやり直してよい */
const BACKGROUND_LIMIT = 30_000;

export function createApp(cfg: Config, fetcher: Fetcher) {
  // 同じインスタンスの中で使い回す状態。インスタンスが消えたら KV から読み直す
  const memory = new Map<string, GroupState>();
  /** ミラーの確認を始めた時刻。同時に来た問い合わせで、同じ確認を重ねないため */
  const mirrorCheckStarted = new Map<string, number>();

  const remember = (group: Group, state: GroupState) =>
    memory.set(group.key, merge(state, memory.get(group.key) ?? null)!);

  async function load(env: Env, group: Group): Promise<GroupState | null> {
    try {
      return await env.STATE.get<GroupState>(group.key, { type: "json", cacheTtl: 30 });
    } catch (e) {
      console.error("状態を読み取れません", group.key, e);
      return null;
    }
  }

  async function save(env: Env, group: Group, state: GroupState): Promise<void> {
    try {
      await env.STATE.put(group.key, JSON.stringify(state));
    } catch (e) {
      console.error("状態を保存できません", group.key, e);
    }
  }

  /** ミラーを確認する権利を取る。ほかの問い合わせが確認中なら false。 */
  function claimMirrorCheck(group: Group): boolean {
    if (Date.now() - (mirrorCheckStarted.get(group.key) ?? 0) < BACKGROUND_LIMIT) return false;
    mirrorCheckStarted.set(group.key, Date.now());
    return true;
  }

  async function runMirrorCheck(env: Env, group: Group, state: GroupState): Promise<void> {
    remember(group, await checkMirrors(cfg, group, state, Date.now(), fetcher));
    mirrorCheckStarted.delete(group.key);
    await save(env, group, memory.get(group.key)!);
  }

  /** 応答に使う状態を返す。前回の確認から時間がたっていれば確認し直す。 */
  async function current(env: Env, ctx: Context, group: Group, needed?: Target): Promise<GroupState | null> {
    const now = Date.now();
    const known = memory.get(group.key) ?? null;
    let need = due(cfg, group, known, now, needed);
    if (!need.official && !need.mirrors) return known;
    // 別のインスタンスが確認を済ませているかもしれない
    const state = merge(known, await load(env, group));
    if (state) remember(group, state);
    need = due(cfg, group, state, now, needed);
    if (!need.official && !need.mirrors) return state;

    const refreshOfficial = async () => {
      const r = await checkOfficial(cfg, group, state, now, fetcher);
      remember(group, r.state);
      return r;
    };

    if (group.type === "deb") {
      // apt は索引を公式から直接取るので、確認を待たずに応答できる
      if (claimMirrorCheck(group)) {
        ctx.waitUntil(refreshOfficial().then((r) => runMirrorCheck(env, group, r.state)));
      }
      return state;
    }

    // dnf に古いハッシュを渡すと、最新のミラーまで不一致になる。公式の確認だけは待つ
    const r = need.official ? await refreshOfficial() : { state: state!, changed: false };
    if (need.mirrors || r.changed) {
      if (claimMirrorCheck(group)) ctx.waitUntil(runMirrorCheck(env, group, r.state));
    } else {
      ctx.waitUntil(save(env, group, r.state));
    }
    return r.state;
  }

  const app = new Hono<{ Bindings: Env }>();

  app.use(async (c, next) => {
    const { protocol, hostname } = new URL(c.req.url);
    const local = hostname === "localhost" || hostname === "127.0.0.1";
    // http で返すと、途中でハッシュやミラー先を書き換えられる
    if (protocol !== "https:" && !local) return c.text("HTTPS で接続してください\n", 403);
    await next();
    // 途中のプロキシに古いハッシュを残さない
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
  });

  app.get("/metalink/:distro", async (c) => {
    const { repo = "", arch = "" } = c.req.query();
    const found = cfg.rpm.get(`${c.req.param("distro")}/${repo}/${arch}`.toLowerCase());
    if (!found) return c.text("対象外のリポジトリです\n", 404);
    const state = await current(c.env, c.executionCtx, found.group, found.target);
    const body = renderMetalink(found.target, state?.targets[found.target.key], Date.now());
    if (!body) return c.text("公式の情報を取得できません\n", 503, { "Retry-After": "60" });
    return c.body(body, 200, { "Content-Type": "application/metalink+xml; charset=utf-8" });
  });

  app.get("/apt/:distro/:release", async (c) => {
    const group = cfg.deb.get(`${c.req.param("distro")}/${c.req.param("release")}`);
    if (!group) return c.text("対象外のリリースです\n", 404);
    return c.text(renderMirrorlist(group, await current(c.env, c.executionCtx, group)));
  });

  app.get("/healthz", (c) => c.text("ok\n"));

  // 保存されている状態を見るだけで、確認はしない
  app.get("/status", async (c) => {
    if (!(await authorized(c.req.header("Authorization"), c.env.STATUS_TOKEN))) return c.text("Unauthorized\n", 401);
    const iso = (ms: number | undefined) => (ms ? new Date(ms).toISOString() : null);
    const groups = await Promise.all(
      cfg.groups.map(async (group) => {
        const state = merge(memory.get(group.key) ?? null, await load(c.env, group));
        return {
          release: group.key,
          officialCheckedAt: iso(state?.officialCheckedAt),
          mirrorsCheckedAt: iso(state?.mirrorsCheckedAt),
          targets: group.targets.map((t) => {
            const s = state?.targets[t.key];
            const official = s?.official.snapshot;
            return {
              target: t.key,
              hash: official?.hash ?? null,
              generatedAt: iso(official && official.time * 1000),
              okAt: iso(s?.official.okAt),
              error: s?.official.error,
              mirrors: t.mirrors.map(({ name, url }) => {
                const m = s?.mirrors[url];
                const lagSeconds = official && m?.snapshot && !m.error ? official.time - m.snapshot.time : null;
                return { name, status: mirrorStatus(s, url), lagSeconds, error: m?.error };
              }),
            };
          }),
        };
      }),
    );
    return c.json({ groups });
  });

  return app;
}

type Context = Pick<ExecutionContext, "waitUntil">;

async function authorized(header: string | undefined, token: string | undefined): Promise<boolean> {
  if (!token || !header) return false;
  const digest = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [a, b] = await Promise.all([digest(header), digest(`Bearer ${token}`)]);
  const [x, y] = [new Uint8Array(a), new Uint8Array(b)];
  return x.reduce((diff, v, i) => diff | (v ^ y[i]!), 0) === 0;
}
