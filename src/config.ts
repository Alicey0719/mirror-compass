import { parse } from "yaml";

/** 無料プランの外部リクエストは1回の実行で50件まで。リダイレクトも数えられるので余裕を残す。 */
const MAX_REQUESTS = 40;
/** 無料プランの KV への書き込みは1日1,000回まで */
const MAX_WRITES_PER_DAY = 1000;
/** 応答後の処理は30秒で打ち切られる。停止中のホストが複数あっても収まるようにする */
const MAX_TIMEOUT = 10_000;

export interface Mirror {
  name: string;
  url: string;
}

/** 鮮度を確認する単位。rpm はリポジトリ、deb はスイートごと。 */
export interface Target {
  key: string;
  type: "rpm" | "deb";
  /** ベース URL から見た、鮮度の確認に使うファイルのパス */
  marker: string;
  official: string;
  /** 公式のハッシュを、marker ではなくこの metalink から取る */
  officialMetalink?: string;
  mirrors: Mirror[];
}

/** 確認と保存をまとめて行う単位。"rocky/9" や "ubuntu/noble" など */
export interface Group {
  key: string;
  type: "rpm" | "deb";
  targets: Target[];
}

export interface Config {
  officialInterval: number;
  mirrorInterval: number;
  timeout: number;
  maxConnsPerHost: number;
  groups: Group[];
  /** "rocky/baseos-9/x86_64" → リポジトリ */
  rpm: Map<string, { group: Group; target: Target }>;
  /** "ubuntu/noble" → リリース */
  deb: Map<string, Group>;
}

type Obj = Record<string, unknown>;

function fail(where: string, message: string): never {
  throw new Error(`config.yaml: ${where}: ${message}`);
}

function object(v: unknown, where: string, allowed?: string[]): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(where, "マッピングで指定してください");
  if (allowed) {
    for (const k of Object.keys(v)) {
      if (!allowed.includes(k)) fail(where, `未知のキー "${k}"（使えるのは ${allowed.join(", ")}）`);
    }
  }
  return v as Obj;
}

function duration(v: unknown, where: string): number {
  const m = typeof v === "string" ? /^(\d+)(s|m|h)$/.exec(v) : null;
  if (!m || Number(m[1]) === 0) fail(where, `"30m" のような形式で指定してください（指定値: ${String(v)}）`);
  return Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"];
}

function integer(v: unknown, where: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    fail(where, `${min}〜${max} の整数で指定してください（指定値: ${String(v)}）`);
  }
  return v;
}

function baseUrl(v: unknown, where: string): string {
  if (typeof v !== "string" || !URL.canParse(v)) fail(where, `URL が正しくありません（指定値: ${String(v)}）`);
  const u = new URL(v);
  // 公式のハッシュを途中で書き換えられると、すべての判定が意味を失う
  if (u.protocol !== "https:") fail(where, "https で指定してください");
  if (u.search || u.hash || u.username || /\s/.test(v)) fail(where, "パスまでの URL を指定してください");
  return v.replace(/\/+$/, "");
}

function names(v: unknown, where: string): string[] {
  if (!Array.isArray(v) || v.length === 0) fail(where, "1つ以上のリストで指定してください");
  for (const s of v) {
    if (typeof s !== "string" || !/^[\w.-]+$/.test(s)) {
      fail(where, `使えない値 "${String(s)}"（数字だけの値は "9" のように引用符で囲んでください）`);
    }
  }
  return v as string[];
}

function mirrorList(v: unknown, where: string): Mirror[] {
  if (!Array.isArray(v)) fail(where, "リストで指定してください（なければ []）");
  const seen = new Set<string>();
  return v.map((item, i) => {
    const at = `${where}[${i}]`;
    const m = object(item, at, ["name", "url"]);
    const [name] = names([m.name], `${at}.name`);
    const url = baseUrl(m.url, `${at}.url`);
    for (const id of [name!, url]) {
      if (seen.has(id)) fail(at, `"${id}" が重複しています`);
      seen.add(id);
    }
    return { name: name!, url };
  });
}

export function parseConfig(text: string): Config {
  const root = object(parse(text), "全体", ["probe", "distros"]);
  const p = object(root.probe, "probe", [
    "official_interval",
    "mirror_interval",
    "timeout",
    "max_conns_per_host",
  ]);
  const cfg: Config = {
    officialInterval: duration(p.official_interval, "probe.official_interval"),
    mirrorInterval: duration(p.mirror_interval, "probe.mirror_interval"),
    timeout: duration(p.timeout, "probe.timeout"),
    maxConnsPerHost: integer(p.max_conns_per_host, "probe.max_conns_per_host", 1, 6),
    groups: [],
    rpm: new Map(),
    deb: new Map(),
  };
  if (cfg.timeout > MAX_TIMEOUT) fail("probe.timeout", `${MAX_TIMEOUT / 1000}s 以下にしてください`);

  for (const [distro, raw] of Object.entries(object(root.distros, "distros"))) {
    const at = `distros.${distro}`;
    if (!/^[a-z0-9-]+$/.test(distro)) fail(at, "名前には英小文字・数字・ハイフンだけが使えます");
    const type = object(raw, at).type;
    if (type !== "rpm" && type !== "deb") fail(`${at}.type`, "rpm か deb を指定してください");
    const d = object(raw, at, [
      "type",
      "official",
      "mirrors",
      "releases",
      ...(type === "rpm" ? ["path", "arches", "official_metalink"] : []),
    ]);
    const official = baseUrl(d.official, `${at}.official`);
    const mirrors = mirrorList(d.mirrors, `${at}.mirrors`);
    const releases = Object.entries(object(d.releases, `${at}.releases`));

    for (const [release, list] of releases) {
      const items = names(list, `${at}.releases.${release}`);
      const group: Group = { key: `${distro}/${release}`, type, targets: [] };
      cfg.groups.push(group);
      if (type === "deb") {
        for (const suite of items) {
          const key = `${group.key}/${suite}`;
          group.targets.push({ key, type, marker: `dists/${suite}/InRelease`, official, mirrors });
        }
        cfg.deb.set(group.key, group);
        continue;
      }
      const path = d.path;
      if (typeof path !== "string") fail(`${at}.path`, "文字列で指定してください");
      for (const repo of items) {
        for (const arch of names(d.arches, `${at}.arches`)) {
          const expand = (template: string, where: string) => {
            const s = template.replaceAll("{release}", release).replaceAll("{repo}", repo).replaceAll("{arch}", arch);
            if (/[{}]/.test(s)) fail(where, "使えるのは {release} {repo} {arch} だけです");
            return s;
          };
          const dir = expand(path, `${at}.path`).replace(/^\/+|\/+$/g, "");
          const key = `${distro}/${repo}-${release}/${arch}`;
          const target: Target = { key, type, marker: `${dir}/repodata/repomd.xml`, official, mirrors };
          if (d.official_metalink !== undefined) {
            const where = `${at}.official_metalink`;
            const url = expand(String(d.official_metalink), where);
            if (!URL.canParse(url) || !url.startsWith("https://")) fail(where, "https の URL を指定してください");
            target.officialMetalink = url;
          }
          group.targets.push(target);
          cfg.rpm.set(key.toLowerCase(), { group, target });
        }
      }
    }
  }
  if (cfg.groups.length === 0) fail("distros", "対象が1つもありません");

  for (const g of cfg.groups) {
    const requests = g.targets.reduce((n, t) => n + 1 + t.mirrors.length, 0);
    if (requests > MAX_REQUESTS) {
      fail(g.key, `1回の確認に ${requests} 件のリクエストが必要です。リポジトリかミラーを減らして ${MAX_REQUESTS} 件以下にしてください`);
    }
  }
  const writes = writesPerDay(cfg);
  if (writes > MAX_WRITES_PER_DAY) {
    fail("probe", `KV への書き込みが1日最大 ${writes} 回になり、無料プランの ${MAX_WRITES_PER_DAY} 回を超えます。間隔を広げてください`);
  }
  return cfg;
}

/** 公式の確認結果を使い回す時間。apt は索引を公式から直接取るので、ミラーと比べるときだけ分かればよい。 */
export function officialInterval(cfg: Config, group: Group): number {
  return group.type === "rpm" ? cfg.officialInterval : cfg.mirrorInterval;
}

/** すべてのリリースが絶えず使われた場合の、KV への書き込み回数 */
export function writesPerDay(cfg: Config): number {
  const day = 24 * 3_600_000;
  return Math.ceil(cfg.groups.reduce((n, g) => n + day / Math.min(officialInterval(cfg, g), cfg.mirrorInterval), 0));
}
