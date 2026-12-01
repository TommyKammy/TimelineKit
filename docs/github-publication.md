# GitHub公開準備・MIT移行の検証記録

2026-12-01（JST）。本書は初回push前に採取した検証記録であり、未来のpush成功を先に主張するものではありません。到達commitはGitHubの`main`とローカルの追跡refで確認します。

## 公開先と履歴の保全

- GitHub: https://github.com/TommyKammy/TimelineKit （ユーザー指定、Publicであることを確認）。
- 公開範囲とMITへの統一は、ユーザーの明示承認によります。
- GitHub側の初期`main`は`089f44b60a70ebe4bbb1e2b40691eac649e53888`（MIT LICENSEのみ）。ローカルとは共通祖先がなかったため、通常mergeで両履歴を保全します。
- ローカルの元20 commitとignore commit `f098319f8fb09a263bdc89a8e133d771434becf2`を維持します。履歴書換え・force push・tagや別branchの一括送信は行いません。
- push前に実際のremote SHAとancestor関係を再確認し、`main:main`のみを通常pushします。競合や更新があれば上書きせず停止します。

## ライセンスとnpm非公開の維持

- root [LICENSE](../LICENSE)はGitHub側のMIT本文・権利者表記をbyte同一で保全します。
- [core LICENSE](../packages/core/LICENSE) / [element LICENSE](../packages/element/LICENSE)もrootとbyte一致です。SHA-256は`628b0fbed0b58901c8032af787bb39772fb6f7630ccbea81e41aacfb71e08db6`。
- root / core / elementのmanifestを`license: MIT`で統一しました。`private: true`、version `0.0.0`、publishConfigなし、publish scriptなしは維持します。
- npm publish・namespace確保・registryへの照会は行いません。GitHub source公開とnpm公開は別です。
- tarball中のLICENSE存在・非空・root本文との完全一致を配布検証で必須化しました。既存のfiles whitelist、source / test / fixture / secret非混入検査は弱めていません。

## 今回の再検証

SDKのruntime / 型 / fixture / Schema / 独立テスト / lockfileは変更せず、管理者が両Nodeで直列実行しました。

| command | Node 26.13.0 | Node 24.22.2 |
|---|---|---|
| `pnpm verify` | 629 tests / 48 files成功 | 629 tests / 48 files成功 |
| `pnpm verify:consumers` | 実tarball・公開型・Node DOMなし・実Chromium成功 | 同左 |
| `pnpm verify:bundles` | 記録済みartifact SHA / サイズ / 公開文書と一致 | canonical toolchain差を避け未実行 |

### MIT適用後の実tarball（両Nodeで同一）

| package | bytes | files | SHA-256 |
|---|---:|---:|---|
| `@timelinekit/core` | 70,138 | 38 | `cf152150f77d7829e441caa0e629be4e688039d97dd2754f525ffa0e62648524` |
| `@timelinekit/element` | 78,384 | 62 | `8c23a2b2044a2cd9f2590151ff0131be90bd3cacade43a263b442a6b118626fd` |

両tarballのLICENSE本文SHAは上記rootと同じです。source / secret検出は0、workspace sourceからではなく実tarballを空consumerへoffline / ignore-scriptsで導入しました。検証用temp directoryは正常終了時に削除済みです。tarball自体はGitへ追加しません。

MIT前の69,485 / 77,639 Bと過去digest・性能記録は当時の履歴として残します。今回は新しい性能測定や3engine UI / HTTP統合の再実行を主張しません。これらの旧証跡をMIT後の新しい測定値として書き換えていません。

## 除外と全履歴監査

- [.gitignore](../.gitignore)で手動pack archive、SQLite DB / WAL / journal、dotenv、認証key、local credential設定、opt-in性能画像を追加除外しました。仮想pathの陽性34件 / 陰性9件を検証し、当時のtracked 250 pathsは除外されませんでした。
- 意図的に追跡するbrowser / integrationのPNG、SQL / JSON / Schema / fixture、canonical測定記録は維持します。ローカル専用の無関係なディレクトリは参照・追跡しません。
- 元20 commitの全385 blob（9,547,957 bytes）をローカルで走査しました。秘密鍵 / 主要token / URL埋込credential等の高確度pattern検出は0でした。password候補9件はloopback demo / テストの固定入力で、redacted contextを管理者が確認しました。実際の認証値を監査ログへ出力しません。
- このpattern検査は秘密情報が一切ないことの数学的証明ではありません。追加commitのmetadata / blobも、push直前に同様の検査対象にします。既知のdemo候補以外があれば送信しません。
- 詳細な検証logや監督用snapshot、手動archive、DB、依存物、build出力は送信対象へ追加しません。

## 歴史記録と参照

- [リリースノート](release-notes-v0.1.md) / [受入追跡](acceptance-tracking.md)の当時のUNLICENSED / NoPush本文は、冒頭のsuperseding注記で現方針と区別します。
- [README](../README.md) / [配布ガイド](distribution-guide.md) / [互換性](compatibility.md)
- [配布検証](../scripts/verify-consumers.mjs) / [package境界検証](../scripts/check-packages.mjs)
