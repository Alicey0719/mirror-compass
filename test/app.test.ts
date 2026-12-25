import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp, type Env } from "../src/app";
import { parseConfig } from "../src/config";

const CONFIG = `
probe: { official_interval: 30m, mirror_interval: 90m, timeout: 10s, max_conns_per_host: 2 }
distros:
  rocky:
    type: rpm
    path: "{release}/{repo}/{arch}/os"
    arches: [x86_64]
    releases: { "9": [BaseOS, AppStream, CRB] }
    official: https://official.test/rocky
    mirrors:
      - { name: a, url: https://a.test/rocky }
      - { name: b, url: https://b.test/rocky }
  epel:
    type: rpm
    path: "{release}/{arch}"
    arches: [x86_64]
    releases: { "9": [epel] }
    official: https://blocked.test/epel
    official_metalink: "https://metalink.test/metalink?repo={repo}-{release}&arch={arch}"
    mirrors:
      - { name: a, url: https://a.test/epel }
  ubuntu:
    type: deb
    releases: { noble: [noble, noble-updates] }
    official: https://official.test/ubuntu
    mirrors:
      - { name: a, url: https://a.test/ubuntu }
      - { name: b, url: https://b.test/ubuntu }
  debian-security:
    type: deb
    releases: { trixie: [trixie-security] }
    official: https://security.test/debian-security
    mirrors: []
`;
const BASEOS = "/metalink/rocky?arch=x86_64&repo=BaseOS-9";
const NOBLE = "/apt/ubuntu/noble";

const repomd = (v: number) => `<repomd><data><timestamp>${1_798_000_000 + v}</timestamp></data></repomd>`;
const inRelease = (v: number) =>
  `-----BEGIN PGP SIGNED MESSAGE-----\n\nDate: ${new Date((1_798_000_000 + v) * 1000).toUTCString()}\n${"x".repeat(9000)}`;
const metalink = (v: number) =>
  `<metalink><mm0:timestamp>1</mm0:timestamp><size>1</size><hash type="sha256">${createHash("sha256").update(repomd(v)).digest("hex")}</hash></metalink>`;

type Reply = number | "timeout" | ((url: string, init: RequestInit) => Response | Promise<Response>);
/** 偽のホスト。400 未満の数値はリポジトリの版、400 以上は HTTP ステータス */
let hosts: Record<string, Reply>;
let requests: { host: string; url: string; status: number | string }[];
let store: Map<string, string>;
let writes: number;
let env: Env;
let app: ReturnType<typeof createApp>;

const fetcher = async (url: string, init: RequestInit) => {
  const { host } = new URL(url);
  const reply = hosts[host]!;
  const headers = init.headers as Record<string, string>;
  let res: Response;
  if (reply === "timeout") {
    requests.push({ host, url, status: "timeout" });
    throw new DOMException("timed out", "TimeoutError");
  }
  if (typeof reply === "function") res = await reply(url, init);
  else if (reply >= 400) res = new Response("error", { status: reply });
  else if (headers["If-None-Match"] === `"${reply}"`) res = new Response(null, { status: 304 });
  else {
    const make = host === "metalink.test" ? metalink : url.endsWith("InRelease") ? inRelease : repomd;
    res = new Response(make(reply), { headers: { ETag: `"${reply}"` } });
  }
  requests.push({ host, url, status: res.status });
  return res;
};

const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
/** 別のインスタンスで動き出した状態。メモリは空で、KV だけが残る */
const newInstance = (config = CONFIG) => (app = createApp(parseConfig(config), fetcher));

/** 問い合わせて、応答と、応答までに送ったリクエスト数を返す。応答後の処理も終わるまで待つ */
async function get(path: string, headers: Record<string, string> = {}) {
  requests = [];
  const background: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void background.push(p), passThroughOnException() {}, props: {} };
  const res = await app.request(path, { headers }, env, ctx as unknown as ExecutionContext);
  const body = await res.text();
  await Promise.all(background);
  return { status: res.status, body, res, hosts: [...body.matchAll(/https:\/\/(\w+)\.test/g)].map((m) => m[1]) };
}
/** 初回の応答にはミラーの情報がまだないので、1回問い合わせて確認を済ませておく */
async function warm(path: string) {
  await get(path);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 26) });
  vi.spyOn(console, "error").mockImplementation(() => {});
  hosts = { "official.test": 1, "metalink.test": 1, "a.test": 1, "b.test": 1 };
  store = new Map();
  writes = 0;
  env = {
    STATUS_TOKEN: "secret",
    STATE: {
      get: async (k: string) => JSON.parse(store.get(k) ?? "null"),
      put: async (k: string, v: string) => void (writes++, store.set(k, v)),
    } as unknown as KVNamespace,
  };
  newInstance();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("dnf", () => {
  test("最初は公式だけを返し、次からは設定の順にミラーを並べて最後に公式を置く", async () => {
    expect((await get(BASEOS)).hosts).toEqual(["official"]);
    const r = await get(BASEOS);
    expect(r.hosts).toEqual(["a", "b", "official"]);
    expect(r.res.headers.get("Content-Type")).toContain("application/metalink+xml");
    expect(r.body).toContain(createHash("sha256").update(repomd(1)).digest("hex"));
  });

  test("公式が更新されていれば、その場で新しいハッシュを返し、遅れたミラーを外す", async () => {
    await warm(BASEOS);
    later(30);
    Object.assign(hosts, { "official.test": 2, "b.test": 2 });
    const first = await get(BASEOS);
    expect(first.body).toContain(createHash("sha256").update(repomd(2)).digest("hex"));
    expect(first.hosts).toEqual(["official"]);
    // 公式の更新に気づくと、期限前でもミラーを確認し直している
    expect((await get(BASEOS)).hosts).toEqual(["b", "official"]);
  });

  test("停止・404・エラーページのミラーは外れ、復旧すれば戻る", async () => {
    for (const reply of ["timeout", 522, 404, () => new Response("<html>maintenance</html>")] as Reply[]) {
      hosts["a.test"] = reply;
      later(90);
      await get(BASEOS);
      expect((await get(BASEOS)).hosts, String(reply)).toEqual(["b", "official"]);
    }
    hosts["a.test"] = 1;
    later(90);
    await get(BASEOS);
    expect((await get(BASEOS)).hosts).toEqual(["a", "b", "official"]);
  });

  test("公式に接続できない間は、最後のハッシュを使い続け、問い合わせのたびに待たせない", async () => {
    await warm(BASEOS);
    later(30);
    hosts["official.test"] = "timeout";
    expect((await get(BASEOS)).hosts).toEqual(["a", "b", "official"]);
    await get(BASEOS);
    expect(requests).toEqual([]);
  });

  test("公式のハッシュを一度も取れていなければ 503 を返し、次の問い合わせで取り直す", async () => {
    hosts["official.test"] = "timeout";
    expect((await get(BASEOS)).status).toBe(503);
    hosts["official.test"] = 1;
    expect((await get(BASEOS)).status).toBe(200);
  });

  test("公式を24時間確認できなければ、古いハッシュを配らずにエラーにする", async () => {
    await warm(BASEOS);
    hosts["official.test"] = "timeout";
    later(23 * 60);
    expect((await get(BASEOS)).status).toBe(200);
    later(2 * 60);
    expect((await get(BASEOS)).status).toBe(503);
    hosts["official.test"] = 1;
    later(30);
    expect((await get(BASEOS)).status).toBe(200);
  });

  test("リダイレクトと巨大な応答は受け付けない", async () => {
    let read = 0;
    const redirects = new Set<string | undefined>();
    hosts["a.test"] = (_url, init) => {
      redirects.add(init.redirect);
      return new Response(null, { status: 302, headers: { Location: "http://evil.test/" } });
    };
    hosts["b.test"] = () =>
      new Response(new ReadableStream({ pull: (c) => void (read++, c.enqueue(new Uint8Array(64 * 1024))) }));
    await warm(BASEOS);
    expect([...redirects]).toEqual(["manual"]);
    expect(read).toBeLessThan(30);
    expect((await get(BASEOS)).hosts).toEqual(["official"]);
  });

  test("official_metalink があれば、公式のハッシュをそこから取る", async () => {
    await warm("/metalink/epel?repo=epel-9&arch=x86_64&infra=stock");
    expect(requests.map((r) => r.host)).toEqual(["metalink.test", "a.test"]);
    expect((await get("/metalink/epel?repo=epel-9&arch=x86_64")).hosts).toEqual(["a", "blocked"]);
  });

  test("リポジトリ名の大文字・小文字は区別しない。対象外は 404", async () => {
    expect((await get("/metalink/rocky?arch=x86_64&repo=baseos-9")).status).toBe(200);
    expect((await get("/metalink/rocky?arch=x86_64&repo=BaseOS-7")).status).toBe(404);
    expect((await get("/metalink/unknown")).status).toBe(404);
  });
});

describe("apt", () => {
  test("索引は常に公式から取り、パッケージ本体はミラーを優先する", async () => {
    await warm(NOBLE);
    expect((await get(NOBLE)).body).toBe(
      [
        "https://official.test/ubuntu/\tpriority:1 type:index",
        "https://a.test/ubuntu/\tpriority:10",
        "https://b.test/ubuntu/\tpriority:11",
        "https://official.test/ubuntu/\tpriority:900",
        "",
      ].join("\n"),
    );
  });

  test("遅れたミラーはパッケージ本体だけに使い、停止したミラーは外す", async () => {
    Object.assign(hosts, { "official.test": 2, "b.test": "timeout" });
    await warm(NOBLE);
    const { body } = await get(NOBLE);
    expect(body).toContain("https://a.test/ubuntu/\tpriority:10 type:deb\n");
    expect(body).not.toContain("b.test");
  });

  test("InRelease は先頭だけを取得し、Range 非対応のミラーとも比べられる", async () => {
    const ranges = new Set<string | undefined>();
    hosts["b.test"] = (_url, init) => {
      ranges.add((init.headers as Record<string, string>).Range);
      return new Response(inRelease(1).slice(0, 4096), { status: 206 });
    };
    await warm(NOBLE);
    expect([...ranges]).toEqual(["bytes=0-4095"]);
    expect((await get(NOBLE)).body).toContain("https://b.test/ubuntu/\tpriority:11\n");
  });

  test("公式の応答を待たずに返す", async () => {
    const pending: (() => void)[] = [];
    hosts["official.test"] = () => new Promise((r) => pending.push(() => r(new Response(inRelease(1)))));
    const background: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void background.push(p) } as unknown as ExecutionContext;
    const res = await app.request(NOBLE, {}, env, ctx);
    expect(await res.text()).toContain("official.test");
    expect(pending).toHaveLength(2);
    pending.forEach((done) => done());
    await Promise.all(background);
  });

  test("ミラーのないリリースは、何も確認せずに公式を返す", async () => {
    const r = await get("/apt/debian-security/trixie");
    expect(r.hosts).toEqual(["security", "security"]);
    expect(requests).toEqual([]);
    expect((await get("/apt/ubuntu/trusty")).status).toBe(404);
  });
});

describe("負荷", () => {
  test("期限までは、別のインスタンスでも確認し直さない", async () => {
    await warm(BASEOS);
    later(29);
    await get("/metalink/rocky?arch=x86_64&repo=AppStream-9");
    expect(requests).toEqual([]);
    newInstance();
    expect((await get(BASEOS)).hosts).toEqual(["a", "b", "official"]);
    expect(requests).toEqual([]);
    expect(writes).toBe(1);
  });

  test("30分後は公式だけ、90分後はミラーも確認する。未更新なら 304 で済む", async () => {
    await warm(BASEOS);
    later(30);
    await get(BASEOS);
    expect(requests.map((r) => [r.host, r.status])).toEqual(Array(3).fill(["official.test", 304]));
    later(60);
    await get(BASEOS);
    expect(requests).toHaveLength(9);
    expect(requests.every((r) => r.status === 304)).toBe(true);
    expect(writes).toBe(3);
  });

  test("停止中のホストに、同じ回で何度も接続しない", async () => {
    hosts["a.test"] = "timeout";
    await get(BASEOS);
    expect(requests.filter((r) => r.host === "a.test")).toHaveLength(2);
  });

  test("同時に問い合わせが来ても、ミラーの確認は1回だけ", async () => {
    requests = [];
    const background: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void background.push(p) } as unknown as ExecutionContext;
    await Promise.all(["BaseOS", "AppStream", "CRB"].map((r) => app.request(`/metalink/rocky?arch=x86_64&repo=${r}-9`, {}, env, ctx)));
    await Promise.all(background);
    expect(requests.filter((r) => r.host === "a.test")).toHaveLength(3);
    expect(writes).toBe(1);
  });

  test("同時接続を、同じホストには設定値まで、全体では6本までに抑える", async () => {
    const active: Record<string, number> = {};
    let [total, maxHost, maxTotal] = [0, 0, 0];
    const slow = async (url: string) => {
      const { host } = new URL(url);
      maxHost = Math.max(maxHost, (active[host] = (active[host] ?? 0) + 1));
      maxTotal = Math.max(maxTotal, ++total);
      await new Promise((r) => setTimeout(r, 2));
      active[host]!--;
      total--;
      return new Response(repomd(1));
    };
    for (const h of Object.keys(hosts)) hosts[h] = slow;
    await get(BASEOS);
    expect(maxHost).toBe(2);
    expect(maxTotal).toBeLessThanOrEqual(6);
  });
});

describe("設定の変更と障害", () => {
  test("http の問い合わせには応じず、応答をキャッシュさせない", async () => {
    expect((await get("http://mirrorlist.example.com" + BASEOS)).status).toBe(403);
    const ok = await get("https://mirrorlist.example.com" + BASEOS);
    expect(ok.status).toBe(200);
    expect(ok.res.headers.get("Cache-Control")).toBe("no-store");
  });

  test("ミラーを差し替えると、確認が済んでから案内し、古い状態は消える", async () => {
    await warm(BASEOS);
    hosts["new.test"] = 1;
    newInstance(CONFIG.replace("{ name: a, url: https://a.test/rocky }", "{ name: a, url: https://new.test/rocky }"));
    expect((await get(BASEOS)).hosts).toEqual(["b", "official"]);
    expect((await get(BASEOS)).hosts).toEqual(["new", "b", "official"]);
    later(30);
    await get(BASEOS);
    expect(store.get("rocky/9")).not.toContain("a.test");
  });

  test("KV が使えなくても、dnf にも apt にも応答する", async () => {
    const broken = () => Promise.reject(new Error("limit exceeded"));
    env.STATE = { get: broken, put: broken } as unknown as KVNamespace;
    expect((await get(BASEOS)).hosts).toEqual(["official"]);
    expect((await get(BASEOS)).hosts).toEqual(["a", "b", "official"]);
    expect((await get(NOBLE)).status).toBe(200);
  });

  test("/status はトークンが必要で、確認は行わない", async () => {
    await warm(BASEOS);
    expect((await get("/status")).status).toBe(401);
    expect((await get("/status", { Authorization: "Bearer wrong" })).status).toBe(401);
    later(120);
    const ok = await get("/status", { Authorization: "Bearer secret" });
    expect(requests).toEqual([]);
    expect(JSON.parse(ok.body).groups[0].targets[0].mirrors[0]).toEqual({ name: "a", status: "fresh", lagSeconds: 0 });
    env.STATUS_TOKEN = undefined;
    expect((await get("/status", { Authorization: "Bearer undefined" })).status).toBe(401);
    expect((await get("/healthz")).status).toBe(200);
  });
});
