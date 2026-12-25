import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseConfig, writesPerDay } from "../src/config";

const base = `
probe: { official_interval: 30m, mirror_interval: 90m, timeout: 10s, max_conns_per_host: 2 }
distros:
  rocky:
    type: rpm
    path: "{release}/{repo}/{arch}/os"
    arches: [x86_64]
    releases: { "9": [BaseOS] }
    official: https://official.test/rocky/
    mirrors:
      - { name: a, url: https://a.test/rocky/ }
`;

test("config.yaml は正しく、無料枠に収まる", () => {
  const cfg = parseConfig(readFileSync("config.yaml", "utf8"));
  expect(cfg.groups.length).toBeGreaterThan(0);
  expect(writesPerDay(cfg)).toBeLessThanOrEqual(1000);
});

test("URL の末尾のスラッシュは無視する", () => {
  const [group] = parseConfig(base).groups;
  expect(group!.targets).toMatchObject([
    {
      marker: "9/BaseOS/x86_64/os/repodata/repomd.xml",
      official: "https://official.test/rocky",
      mirrors: [{ url: "https://a.test/rocky" }],
    },
  ]);
});

test.each([
  ["未知のキー", base.replace("mirrors:", "mirors:"), /未知のキー "mirors"/],
  ["URL の誤り", base.replace("https://a.test", "a.test"), /mirrors\[0\]\.url: URL が正しくありません/],
  ["http のミラー", base.replace("https://a.test", "http://a.test"), /https で指定/],
  ["http の公式", base.replace("https://official", "http://official"), /https で指定/],
  ["間隔の書式", base.replace("90m", "90"), /mirror_interval/],
  ["引用符のない数値", base.replace("[BaseOS]", "[9]"), /引用符/],
  ["ミラーの重複", base + "      - { name: a, url: https://b.test }\n", /重複/],
  ["長すぎるタイムアウト", base.replace("10s", "20s"), /timeout: 10s 以下/],
  ["path の誤り", base.replace("{repo}", "{rep}"), /\{release\} \{repo\} \{arch\}/],
  ["1回の件数が多すぎる", base.replace("[BaseOS]", `[${Array.from({ length: 21 }, (_, i) => `r${i}`)}]`), /42 件のリクエスト/],
  ["間隔が短すぎて KV の枠を超える", base.replace("30m", "1m"), /1日最大 1440 回/],
])("%s はエラーになる", (_name, text, message) => {
  expect(() => parseConfig(text)).toThrow(message);
});
