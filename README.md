# mirror-compass

dnf と apt に「どのミラーを、どの順で使うか」を返す Cloudflare Worker です。パッケージ本体は配信しません。

- 停止中のミラーは案内から外し、復旧すれば自動で戻します。
- 公式より古いミラーから、古いパッケージ情報を取らせません。
- ミラー先と優先順は [config.yaml](config.yaml) で管理します。各サーバの設定を変える必要はありません。

| ミラーの状態 | dnf（metalink） | apt（mirrorlist） |
|---|---|---|
| 公式と一致 | 優先順に載せる | 優先順に載せる |
| 同期遅れ | 載せない | パッケージ本体だけに使う（なければ次の候補へ） |
| 停止・エラー | 載せない | 載せない |
| 公式 | 最後に載せる | 索引は最優先、パッケージ本体は最後 |

定期実行はしません。サーバから問い合わせが来たときに、前回の確認から時間がたっていれば確認します。

1. 公式の確認から30分以上たっていれば、公式を確認してから応答します（apt は待たずに応答します）。
2. ミラーの確認から90分以上たっているか、公式が更新されていれば、応答した後にミラーを確認します。

確認の単位は「Rocky 9」のようなリリースごとです。誰も使っていないリリースは確認しません。

## ミラーを差し替える

1. `config.yaml` の `mirrors` を編集します。上から順に優先されます。
2. `main` に push します。検査に通ればデプロイされます。

設定に誤りがあるときや、無料プランの枠に収まらないときは、デプロイ前の検査で止まります。動作中のものには影響しません。追加したミラーは、確認が済んでから案内されます。確認結果を使い回す時間も、同じファイルの `probe` で変えられます。

ミラーを追加するときは、公的機関・大学・国内大手事業者など、運営元を確認できるところを選んでください。

## 初回のデプロイ

`main` に push すると、Cloudflare（Workers Builds）が検査とデプロイを行います。最初に一度だけ、Cloudflare のダッシュボードで次の設定をします。

1. **Workers & Pages** → **Create application** → **GitHub** の順に開き、このリポジトリを選びます。GitHub 側で許可するリポジトリは、これだけにします。
2. 次のように設定して **Save and Deploy** を押します。

   | 項目 | 値 |
   |---|---|
   | Worker の名前 | `mirror-compass`（`wrangler.jsonc` の `name` と違うと失敗する） |
   | Build command | `npm run check` |
   | Deploy command | `npx wrangler deploy` |
   | Enable Preview Builds | **オフ** |

3. `/status` を使うなら、Worker の **Settings** → **Variables and Secrets** に、種類を Secret にして `STATUS_TOKEN` を追加します。値は `openssl rand -hex 32` で作ります。
4. 「アクセス元を絞る」の設定をします。

Preview Builds を必ずオフにするのは、ビルド環境に Cloudflare を操作できるトークンが渡されるためです。オンのままだと、Renovate が提案しただけの、まだ確認していないパッケージがその環境で動きます。

状態の保存先（KV）と `mirrorlist.alicey.dev` の DNS・証明書は、初回のデプロイで自動的に作られます。

各リリースの最初の応答には公式だけが載り、数十秒後からミラーも載ります。

## 各サーバの設定

元に戻せるよう、先にファイルを控えておきます。コマンドはすべて bash 用です。fish など別の shell を使っているときは、先に `bash` を実行してください。

### Rocky Linux 8 / 9 / 10

```sh
sudo cp -a /etc/yum.repos.d /root/yum.repos.d.bak
sudo sed -i -E "/repo=(BaseOS|AppStream|CRB|PowerTools|extras|security)-[\$]releasever([\$]rltype)?\$/ s#^(mirrorlist|metalink)=https://mirrors\.rockylinux\.org/(mirrorlist|metalink)#metalink=https://mirrorlist.alicey.dev/metalink/rocky#" /etc/yum.repos.d/[Rr]ocky*.repo
```

`baseurl=` で特定のミラーに固定しているサーバは、上のコマンドでは変わりません。代わりに次を使います。

```sh
sudo cp -a /etc/yum.repos.d /root/yum.repos.d.bak
sudo sed -i -E 's#^baseurl=https?://.*/[$]releasever/(BaseOS|AppStream|CRB|PowerTools|extras|security)/[$]basearch/os/?$#metalink=https://mirrorlist.alicey.dev/metalink/rocky?repo=\1-$releasever\&arch=$basearch#' /etc/yum.repos.d/*ocky*.repo
```

### AlmaLinux 8 / 9 / 10

```sh
sudo cp -a /etc/yum.repos.d /root/yum.repos.d.bak
sudo sed -i -E "s#^mirrorlist=https://mirrors\.almalinux\.org/mirrorlist/[\$]releasever/(baseos|appstream|crb|powertools|extras)\$#metalink=https://mirrorlist.alicey.dev/metalink/alma?repo=\1-\$releasever\&arch=\$basearch#" /etc/yum.repos.d/almalinux*.repo
```

### Rocky / AlmaLinux のメタデータの署名を検証する（強く推奨）

標準では、dnf はパッケージの署名だけを検証し、パッケージの一覧（メタデータ）の署名は検証しません。有効にすると、このサーバや Cloudflare アカウントが乗っ取られても、偽の一覧を dnf が拒否します。

```sh
sudo sed -i -E '/^repo_gpgcheck=/d; s/^gpgcheck=1$/&\nrepo_gpgcheck=1/' $(ls /etc/yum.repos.d/{[Rr]ocky,almalinux}*.repo 2>/dev/null)
sudo dnf makecache   # 初回は鍵の取り込みを確認される。自動実行なら -y を付ける
```

EPEL は署名付きのメタデータを配布していないため、対象外です。apt は標準で検証しています。

### EPEL

```sh
sudo sed -i -E "s#^metalink=https://mirrors\.fedoraproject\.org/metalink\?repo=(epel-([\$]releasever|[0-9]+)[^&-]*)&arch=[\$]basearch.*#metalink=https://mirrorlist.alicey.dev/metalink/epel?repo=\1\&arch=\$basearch#" /etc/yum.repos.d/epel.repo
```

`baseurl=` で特定のミラーに固定しているサーバでは、代わりに次を使います。

```sh
sudo sed -i -E 's#^baseurl=https?://.*/epel/([0-9]+|[$]releasever([$][{]stream[^/]*)?)/Everything/([$]basearch|x86_64)/?$#metalink=https://mirrorlist.alicey.dev/metalink/epel?repo=epel-\1\&arch=$basearch#' /etc/yum.repos.d/epel*.repo
```

### Ubuntu 22.04 / 24.04 / 26.04、Debian 12 / 13

```sh
. /etc/os-release
sudo cp -a /etc/apt /root/apt.bak
sudo sed -i -E \
  -e "s#https?://([a-z]+\.)?(archive|security)\.ubuntu\.com/ubuntu/?#mirror+https://mirrorlist.alicey.dev/apt/ubuntu/$VERSION_CODENAME#" \
  -e "s#https?://(deb|security)\.debian\.org/debian-security/?#mirror+https://mirrorlist.alicey.dev/apt/debian-security/$VERSION_CODENAME#" \
  -e "s#https?://deb\.debian\.org/debian/?( |\$)#mirror+https://mirrorlist.alicey.dev/apt/debian/$VERSION_CODENAME\1#" \
  $(ls /etc/apt/sources.list /etc/apt/sources.list.d/{ubuntu,debian}.sources 2>/dev/null)
sudo apt update
```

`ca-certificates` が必要です。署名の設定（`Signed-By`）は変えません。

### 緊急のパッチを当てるとき（dnf）

このサーバが最新を返していても、dnf は手元のキャッシュが切れるまで古い情報を使います。標準の期限は Rocky 9 / 10 が6時間、AlmaLinux 9 / 10 と EPEL 10 が24時間、`metadata_expire` の指定がないリポジトリは dnf の既定の48時間です。

```sh
sudo dnf --refresh upgrade
```

普段の期限を短くするなら、repo ファイルの各リポジトリに `metadata_expire=1h` などを指定します。`fastestmirror` は、有効にすると優先順が変わるため使わないでください。

## エンドポイント

| パス | 内容 |
|---|---|
| `/metalink/{distro}?repo=BaseOS-9&arch=x86_64` | dnf 用 |
| `/apt/{distro}/{release}` | apt 用 |
| `/healthz` | Worker が動いていれば 200 |
| `/status` | 最後に確認したときの、全ミラーの状態と遅れ。見るだけで確認はしない。`Authorization: Bearer <STATUS_TOKEN>` が必要 |

## セキュリティ

| 起こりうること | 対策 |
|---|---|
| ミラーが改ざんされる | dnf は公式のハッシュと照合し、apt は署名を検証する。パッケージの署名検証も有効のまま |
| このサーバや Cloudflare アカウントが乗っ取られる | Rocky / Alma は `repo_gpgcheck=1`、apt は標準の署名検証で、偽の一覧を拒否する。EPEL はパッケージの署名検証だけが残る |
| 通信を書き換えられる | 公式・ミラー・このサーバとも https だけを使う。リダイレクトには従わない |
| 公式を確認できず、パッチが出ていないように見える | 24時間確認できなければ、dnf には古い情報を返さずエラーにする |
| 大量アクセスで無料枠（1日10万回）を使い切られる | WAF で自分のサーバ以外を遮断する（**手動の設定が必要**。下の「アクセス元を絞る」を参照） |
| 依存パッケージが乗っ取られる | 版を固定し、公開から7日待ってから更新する。インストール時のスクリプトは実行しない |

Cloudflare アカウントには、必ず二要素認証を設定してください。

### アクセス元を絞る

返すのは公開ミラーの一覧だけなので、見られても問題はありません。ただし、誰でも呼べるままだと無料枠を使い切られるおそれがあり、その場合は日本時間の午前9時に戻るまで dnf と apt が更新できなくなります。

Cloudflare のダッシュボードで `alicey.dev` を開き、WAF のカスタムルールを1つ追加します（無料プランで可能）。

- 条件：`(http.host eq "mirrorlist.alicey.dev" and not ip.src in {192.0.2.1 2001:db8::/64})`（自分のサーバの IP アドレスに置き換える）
- 動作：Block

サーバの IP アドレスが変わったり増えたりしたら、このルールも更新してください。更新を忘れたサーバは dnf と apt が失敗します。

ドメインで Bot Fight Mode などのボット対策を有効にしていると、dnf と apt も遮断されることがあります。

### 依存パッケージの更新

公開から7日たっていない版は、次の2か所で止めます。日数を変えるときは両方を合わせてください。

- [renovate.json5](renovate.json5)：7日たった版だけを提案します。自動ではマージしません。
- [.npmrc](.npmrc)：手動の `npm install` と、間接的な依存にも7日の制限をかけます。

`main` にマージすると、そのまま本番に反映されます。検査に失敗したときは反映されず、動作中のものが残ります。

既知の脆弱性の修正は、Renovate が7日を待たずに提案します。内容を確認してマージしてください。Renovate の版によっては、`.npmrc` の制限でロックファイルの更新に失敗します。その場合や手動で急ぐときは、そのパッケージだけを例外にして入れます。

```sh
PKG=パッケージ名 VER=版   # 入れたいものに置き換える
npm install "$PKG@$VER" --min-release-age-exclude="$PKG"
```

## 知っておくこと

- **新しいパッチが見えるまで**：dnf は最大30分ほど遅れます。apt は索引を公式から直接取るので遅れません。
- **ミラーの停止や復旧**：最大90分ほど応答に反映されません。その間も、dnf と apt は使えないミラーを飛ばして次の候補に移ります。
- **まれに dnf が失敗する場合**：公式の更新に気づく前に、案内中のミラーがすべて新しくなると、ハッシュが合わずエラーになります。次に公式を確認した時点（最大30分後）で解消します。
- **このサーバが止まった場合**：dnf と apt はパッケージ情報を更新できません。控えておいた設定に戻せば、標準のミラーを使えます。
- **EPEL**：公式サーバがボット対策で Workers からの確認を拒むため、公式のハッシュは Fedora の metalink サービスから取っています（`official_metalink`）。

### 無料プランの上限

超えても課金はされず、エラーになります。

| 項目 | 上限 | この設定での使用量 |
|---|---|---|
| Worker へのアクセス | 1日10万回 | dnf / apt の更新1回につき、リポジトリごとに1回程度 |
| 1回の実行での外部リクエスト | 50件 | 最大25件 |
| KV への書き込み | 1日1,000回 | 全リリースが絶えず使われても 540回ほど |
| CPU 時間 | 1回10ms | デプロイ後にダッシュボードのログで確認する |

外部リクエストと KV への書き込みは、設定を変えて上限を超えそうになると、デプロイ前の検査で止まります。

## 開発

Node.js 22.19 以上と npm 11.17 以上が必要です。npm が古いと `EBADDEVENGINES` で止まるので、`sudo npm install -g npm@11.21.3` などで更新してください。Cloudflare のビルドで使う npm の版は、`package.json` の `packageManager` で決まります。

```sh
npm ci
npm run check   # 型検査、テスト、config.yaml の検査
npm run dev     # 手元で起動。/status を使うなら .dev.vars に STATUS_TOKEN=... を書く
```
