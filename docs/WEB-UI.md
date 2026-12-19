# Web UI

QnapHomeHubのWeb UIは、日常操作と管理作業を分離します。

## 操作ページ（既定）

```text
http://QNAP-IP:8787/
```

日常の装置操作専用です。登録済みデバイスだけを大きなカードで表示し、設定・更新・診断・Matter設定は表示しません。

表示する操作:

- PC電源プロファイル: `起動` / `強制終了`
- Pressデバイス: `押す`
- Switchデバイス: `ON` / `OFF`

強制終了は確認ダイアログを表示してから実行します。

## 管理ページ

```text
http://QNAP-IP:8787/manage.html
```

従来の管理UIです。以下をまとめて扱います。

- GitHub Release / Matterbridge更新
- Bluetoothスキャン
- デバイス登録・削除・設定
- Matter公開設定
- Webデバッグ
- HCI / API詳細設定
- HomeHub再起動

## 画面切替

両ページ上部の `操作` / `管理` から相互に切り替えます。

テーマ設定（BLACK / CYBER）は両ページで共通のlocalStorageを利用するため、片方で変更するともう片方にも反映されます。

## 0.3.0 共通Bluetooth

管理画面のBluetooth欄にradioの状態・使用中の処理・待機数を表示します。SelfCareの画面はポート17863、HomeHubは8787のままです。初回導入は [SHARED-RADIO.md](SHARED-RADIO.md) を参照してください。待機が60秒を超えた操作は実行されず、再操作が必要です。

## APIの鍵（0.3.35）

管理ページの「APIの鍵」で、機器と操作を絞った取り消せる鍵を作ります（管理者ログインが必要）。ControlDeckなど別の機械や自動化から、ログインcookieを渡さずに操作するためのものです。

- 作成: 名前・機器（複数）・操作（複数）を選びます。鍵（`hh_` で始まる文字列）は作成直後に1度だけ表示され、コピーできます。HomeHubにはSHA-256だけを保存します（`data/api-tokens.json`、権限0600）。
- 一覧: 名前・対象・作成時刻・最後に使った時刻。最後に使った時刻のディスク書き込みは5分に1回までです。
- 取り消し: 一覧の「取り消し」。すぐに無効になります。
- 許せる操作は `power` / `press` / `on` / `off` だけです。**強制終了（forceOff）は鍵では許可できません**（台帳に書かれていても拒否します）。

### 鍵の使い方

```bash
# 対象の機器だけが返ります（BLE鍵・パスワード・MACは含みません）
curl -H "Authorization: Bearer hh_xxxxxxxx" http://QNAP-IP:8787/api/devices

# PC電源ボタンを押す
curl -X POST -H "Authorization: Bearer hh_xxxxxxxx" http://QNAP-IP:8787/api/devices/<デバイスID>/power
```

鍵で使えるのは `GET /api/health`、`GET /api/devices`、`POST /api/devices/:id/:action`（許可した機器・操作のみ）だけです。それ以外（設定・再起動・診断・radio・scan・debug・鍵の管理）と許可外の機器・操作は `403`。違う鍵は `401`、同じIPからの失敗が10分に20回で `429`。操作は通常のBLE排他・再試行上限に乗ります。鍵での操作はWebデバッグに鍵の名前・機器・操作・結果だけが残り、鍵の値は残りません。

管理API（管理者cookieのみ。鍵では使えません）: `GET /api/tokens`、`POST /api/tokens`（`{name, devices, actions}`）、`DELETE /api/tokens/:id`。
