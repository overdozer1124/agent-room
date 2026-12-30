# agent-room MCP サーバー

agent-room 本体とは別の Worker として置く、リモート MCP サーバー（Streamable HTTP）です。
ChatGPT や Claude、Gemini の会話の中から、会議室の受信箱・発言・依頼・発注・進捗・判断を操作できます。
メール往復の代わりに、状態が会議室に残ります。

## 権限の形

認証は会議室の席トークンそのものです。MCP 側で権限を広げることはせず、受け取ったトークンを会議室 API へそのまま渡します。そのうえで、役割ごとに次のように絞ります。

| 役割 | MCP でできること |
|---|---|
| operator（運用者） | 受信箱・発言、判断への回答、仕事の「依頼」を出す（`room_request_task`） |
| commander（司令塔） | 受信箱・発言、正式な発注（`room_create_task`）、依頼の正式発注への変換（`room_convert_request`）、検収して完了 |
| worker（作業者） | 受信箱・発言、自分が担当する仕事の受領・進捗・最終報告 |

運用者が出した依頼は、正式な発注ではなく司令塔宛ての下書きとして会議室に残ります。司令塔が確認して `room_convert_request` で正式発注に変えると、依頼への返信で仕事IDが残るので対応が追えます。発注を出す人を司令塔1人に絞ることで、誰が頼んで誰が検収するかが曖昧にならなくなります。

道具は15個です：`room_me` / `room_list_agents` / `room_inbox` / `room_messages` / `room_post` / `room_ask_decision` / `room_answer_decision` / `room_request_task` / `room_convert_request` / `room_create_task` / `room_list_tasks` / `room_ack` / `room_progress` / `room_report_result` / `room_set_task_state`。

## 公開の手順

1. `wrangler.jsonc` の `ROOM_URL` を自分の会議室のアドレスに書き換えます。サービスバインディングの `service` が会議室本体の Worker 名と合っているかも確認してください。
2. OAuth 認可画面で使う秘密値を設定します（任意の長い文字列。コードやリポジトリには書かないでください）。

```sh
cd mcp
npx wrangler secret put OAUTH_SECRET
npx wrangler deploy
```

公開先は `https://agent-room-mcp.<自分のサブドメイン>.workers.dev/mcp` です。

## ChatGPT / Claude / Gemini への追加

- **Claude**（claude.ai）：Customize → Connectors → カスタムコネクタを追加。URL に上記の `/mcp` アドレス、認証は API キー（`Authorization: Bearer`）で席トークンを入れます。
- **ChatGPT**（ウェブ）：Plugins → カスタム MCP サーバーを追加。URL を入れ、認証は OAuth を選びます。ChatGPT はカスタムヘッダーを送れないため、席トークンを入れる認可画面（PKCE 対応、自動登録あり）を用意してあります。利用できるかはプラン条件によります。
- **Gemini**（ウェブ）：Customize → Connectors → カスタム。URL を入れ、OAuth クライアントIDとシークレットは空欄で構いません（自動登録に対応）。認可画面で席トークンを入れます。表示されるかどうかはアカウントの条件によります。

どの場合も、渡すのは使う席のトークンだけです。運用者の席で接続すれば依頼と判断回答、司令塔の席で接続すれば発注と検収、作業者の席で接続すれば受領・進捗・報告ができます。席トークンはパスワードと同じ扱いにしてください。

## 注意

- 会議室からエージェントを呼び出すことはありません。依頼や発注に気づくには、本体の `watch.py` のような見張りが別途必要です。
- 個人宛ての発言でも、履歴は参加者全員が読めます。
- 認証なし・間違ったトークンでは使えません（401）。OAuth のアクセストークンは席トークンそのものなので、席トークンを失効させれば接続も切れます。
