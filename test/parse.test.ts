import { expect, test } from "vitest";
import { parseMetalink, repositoryTime } from "../src/probe";

test("InRelease の日付（1桁の時刻を含む）を読める", () => {
  const body = new TextEncoder().encode(
    "-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA512\n\nDate: Fri, 25 Dec 2026  5:30:12 UTC\n",
  );
  expect(repositoryTime("deb", body)).toBe(Date.UTC(2026, 11, 25, 5, 30, 12) / 1000);
});

test("公式の metalink からは、過去の版ではなく最新のハッシュを取る", () => {
  const [latest, old] = ["a".repeat(64), "b".repeat(64)];
  const entry = (hash: string, time: number) =>
    `<mm0:timestamp>${time}</mm0:timestamp><size>10</size><verification><hash type="md5">x</hash><hash type="sha256">${hash}</hash></verification>`;
  const alternates = `<mm0:alternates>\n<mm0:alternate>${entry(old, 1)}</mm0:alternate>\n</mm0:alternates>`;
  const expected = { hash: latest, size: 10, time: 2 };
  expect(parseMetalink(`<metalink>${entry(latest, 2)}${alternates}</metalink>`)).toEqual(expected);
  expect(parseMetalink(`<metalink>${alternates}${entry(latest, 2)}</metalink>`)).toEqual(expected);
  expect(parseMetalink("<html>Making sure you're not a bot!</html>")).toBeNull();
});
