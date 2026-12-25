import type { Group, Target } from "./config";
import { mirrorStatus, type GroupState, type TargetState } from "./probe";

const xml = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * 公式を確認できないまま使い続けてよい時間。
 * 古いハッシュを配り続けると、新しいパッチが出ていないように見えてしまうので、その前にエラーにする。
 */
const MAX_HASH_AGE = 24 * 3_600_000;

/**
 * dnf 用の metalink。公式と一致するミラーを優先順に並べ、最後に公式を置く。
 * dnf は preference ではなく書かれた順に使うため、並び順が優先順になる。
 * 公式のハッシュを取得できていないか、古すぎれば null。
 */
export function renderMetalink(target: Target, state: TargetState | undefined, now: number): string | null {
  const official = state?.official.snapshot;
  if (!official || now - (state.official.okAt ?? 0) > MAX_HASH_AGE) return null;
  const bases = target.mirrors.filter((m) => mirrorStatus(state, m.url) === "fresh").map((m) => m.url);
  bases.push(target.official);
  const urls = bases.map((base, i) => {
    const scheme = base.slice(0, base.indexOf(":"));
    const url = xml(`${base}/${target.marker}`);
    return `    <url protocol="${scheme}" type="${scheme}" preference="${Math.max(100 - i, 1)}">${url}</url>`;
  });
  return `<?xml version="1.0" encoding="utf-8"?>
<metalink version="3.0" xmlns="http://www.metalinker.org/" type="dynamic" generator="mirror-compass" xmlns:mm0="http://fedorahosted.org/mirrormanager">
 <files>
  <file name="repomd.xml">
   <mm0:timestamp>${official.time}</mm0:timestamp>
   <size>${official.size}</size>
   <verification>
    <hash type="sha256">${official.hash}</hash>
   </verification>
   <resources maxconnections="1">
${urls.join("\n")}
   </resources>
  </file>
 </files>
</metalink>
`;
}

/**
 * apt 用の mirrorlist。priority は小さいほど優先される。
 * 索引は常に公式から取るので、ミラーが遅れていても新しいパッケージが見える。
 * ミラーは主にパッケージ本体に使い、公式と一致していれば索引の予備にもなる。
 */
export function renderMirrorlist({ targets }: Group, state: GroupState | null): string {
  const { official, mirrors } = targets[0]!;
  const lines = [`${official}/\tpriority:1 type:index`];
  mirrors.forEach(({ url }, i) => {
    const statuses = targets.map((t) => mirrorStatus(state?.targets[t.key], url));
    if (statuses.includes("down")) return;
    const priority = `priority:${10 + i}`;
    if (statuses.every((s) => s === "fresh")) lines.push(`${url}/\t${priority}`);
    else if (statuses.some((s) => s === "fresh" || s === "stale")) lines.push(`${url}/\t${priority} type:deb`);
  });
  lines.push(`${official}/\tpriority:900`);
  return lines.join("\n") + "\n";
}
