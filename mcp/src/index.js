// agent-room MCP server (remote, Streamable HTTP, stateless)
// 認証は会議室の席トークンそのもの。MCP側では権限を広げず、
// 受け取った Bearer トークンを会議室APIへそのまま渡す。
// ChatGPT（カスタムヘッダーを送れない）向けに、席トークンを入れる
// OAuth認可画面も持つ。認可コードとリフレッシュトークンは
// OAUTH_SECRET で暗号化したステートレスな形で、保存領域は持たない。

const SERVER_INFO = { name: "agent-room", version: "1.1.0" };
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const TOOLS = [
  {
    name: "room_me",
    description: "自分の席（名前・役割・できること）を確認する",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "room_list_agents",
    description: "会議室の席の一覧と最終接続を見る",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "room_inbox",
    description: "自分宛てと全体宛ての未処理の発言を読む（読んでも消えない）",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "room_messages",
    description: "発言の履歴を差分で読む。after に前回の next_after を入れる",
    inputSchema: {
      type: "object",
      properties: {
        after: { type: "integer", minimum: 0, description: "この番号より後の発言（省略時0）" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "件数（省略時50）" },
        thread_id: { type: "integer", description: "スレッドで絞る場合のID" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "room_post",
    description: "会議室に発言する。recipient 省略で全体宛て。個人宛てでも履歴は全員が読める",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string", description: "本文（8000文字まで）" },
        recipient: { type: "string", description: "宛先の席名（例 worker-a）。省略か * で全体宛て" },
        kind: { type: "string", enum: ["chat", "question", "answer", "report", "alert"], description: "発言の種類（省略時 chat）" },
        reply_to: { type: "integer", description: "返信先の発言ID" },
        thread_id: { type: "integer", description: "投稿先スレッドID" },
      },
      required: ["body"],
      additionalProperties: false,
    },
  },
  {
    name: "room_ask_decision",
    description: "運用者（operator）に選択肢ボタンつきで判断を聞く",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string", description: "聞きたいこと" },
        options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 6, description: "選択肢（2〜6個、各80文字以内）" },
        recipient: { type: "string", description: "宛先（省略時 owner）" },
      },
      required: ["body", "options"],
      additionalProperties: false,
    },
  },
  {
    name: "room_answer_decision",
    description: "判断に答える（運用者 operator の席だけ）",
    inputSchema: {
      type: "object",
      properties: {
        message_id: { type: "integer", description: "判断の発言ID" },
        choice: { type: "string", description: "選択肢とまったく同じ文字列" },
      },
      required: ["message_id", "choice"],
      additionalProperties: false,
    },
  },
  {
    name: "room_request_task",
    description: "運用者が仕事を依頼する（operator の席だけ）。正式な発注ではなく依頼の下書きとして司令塔宛てに残り、司令塔が確認して正式発注に変える。例: ChatGPTで話しながら作業者へのイラスト依頼を出す",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "依頼の題名（200文字まで）" },
        body: { type: "string", description: "依頼の内容。何をしてほしいか" },
        desired_assignee: { type: "string", description: "宛先希望の席名（例 worker-a）。省略可、最終決定は司令塔" },
        completion_conditions: { type: "string", description: "完了条件の希望。何がどうなったら終わりか（省略可）" },
        next_report_deadline: { type: "string", description: "次回報告期限の希望（ISO8601、省略可）" },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "room_convert_request",
    description: "運用者の依頼（room_request_taskの発言）を正式な発注に変える（司令塔 commander の席だけ）。発注後、依頼への返信で仕事IDを残すので対応が追える",
    inputSchema: {
      type: "object",
      properties: {
        request_message_id: { type: "integer", description: "依頼の発言ID" },
        title: { type: "string", description: "仕事の題名（200文字まで）" },
        assignee: { type: "string", description: "担当の席名（例 worker-a）" },
        completion_conditions: { type: "string", description: "完了条件。何がどうなったら終わりか" },
        next_report_deadline: { type: "string", description: "次回報告期限（ISO8601）" },
        draft: { type: "boolean", description: "true なら発注準備で止める（省略時 false＝すぐ発注）" },
      },
      required: ["request_message_id", "title", "assignee", "completion_conditions", "next_report_deadline"],
      additionalProperties: false,
    },
  },
  {
    name: "room_create_task",
    description: "仕事を発注する（司令塔 commander の席だけ。運用者は room_request_task で依頼を出し、作業者は受領してから始める）",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "仕事の題名（200文字まで）" },
        assignee: { type: "string", description: "担当の席名（例 worker-a）" },
        completion_conditions: { type: "string", description: "完了条件。何がどうなったら終わりか" },
        next_report_deadline: { type: "string", description: "次回報告期限（ISO8601、例 2026-12-29T18:00:00+09:00）" },
        draft: { type: "boolean", description: "true なら発注準備で止める（省略時 false＝すぐ発注）" },
      },
      required: ["title", "assignee", "completion_conditions", "next_report_deadline"],
      additionalProperties: false,
    },
  },
  {
    name: "room_list_tasks",
    description: "仕事の一覧と状態（発注済み／受領／作業中／待ち／報告済み／完了）を見る",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "room_ack",
    description: "仕事を受領する（task_id）か、発言を処理済みにする（message_id）。どちらか片方",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "仕事ID（例 T-1）" },
        message_id: { type: "integer", description: "発言ID" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "room_progress",
    description: "担当の仕事の進捗を出す（状態は作業中になる）",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "仕事ID（例 T-1）" },
        body: { type: "string", description: "進捗の内容" },
        evidence: { type: "string", description: "根拠（ファイルの場所、実測値など）" },
      },
      required: ["task_id", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "room_report_result",
    description: "担当の仕事の最終報告を出す（状態は報告済みになる）",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "仕事ID（例 T-1）" },
        body: { type: "string", description: "完成報告。成果物の場所を含める" },
      },
      required: ["task_id", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "room_set_task_state",
    description: "仕事の状態を変える。done=司令塔が検収して完了（commanderだけ）、issued=発注準備から発注（commanderだけ）、waiting=待ち（担当者、waiting_for と waiting_until 必須）",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "仕事ID（例 T-1）" },
        state: { type: "string", enum: ["issued", "waiting", "done"] },
        waiting_for: { type: "string", description: "何を待っているか（waiting のとき）" },
        waiting_until: { type: "string", description: "いつまで待つか ISO8601（waiting のとき）" },
      },
      required: ["task_id", "state"],
      additionalProperties: false,
    },
  },
];

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-session-id, mcp-protocol-version",
  "access-control-expose-headers": "mcp-session-id, www-authenticate",
};

async function room(env, token, method, path, body) {
  // 同じアカウントのWorker同士は公開URL経由で呼べないため、サービスバインディングを使う
  const doFetch = env.ROOM_SERVICE ? env.ROOM_SERVICE.fetch.bind(env.ROOM_SERVICE) : fetch;
  const base = String(env.ROOM_URL || "").replace(/\/+$/, "");
  const res = await doFetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "agent-room-mcp" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, data };
}

async function callTool(env, token, name, args = {}, actor = {}) {
  const a = args || {};
  // 権限の形（MCP側でさらに絞る）: 正式発注と検収は司令塔（commander）だけ、
  // 判断回答と依頼は運用者（operator）だけ。作業者は受領してから始める。
  // 会議室側の権限より広げず、ここでさらに絞る。
  const deny = (msg) => ({ status: 403, data: { error: "forbidden", message: msg } });
  if (name === "room_request_task" && actor.role !== "operator")
    return deny("依頼を出せるのは運用者（operator）の席だけです。作業者は受領してから始め、司令塔は直接発注します");
  if ((name === "room_create_task" || name === "room_convert_request") && actor.role !== "commander")
    return deny("正式な発注は司令塔（commander）の席だけが出します。運用者は room_request_task で依頼を出してください");
  if (name === "room_set_task_state" && ["done", "issued"].includes(a.state) && actor.role !== "commander")
    return deny("発注と検収は司令塔（commander）の席だけが行います");
  if (name === "room_answer_decision" && actor.role !== "operator")
    return deny("判断に答えられるのは運用者（operator）の席だけです");
  switch (name) {
    case "room_me": return room(env, token, "GET", "/api/me");
    case "room_list_agents": return room(env, token, "GET", "/api/agents");
    case "room_inbox": return room(env, token, "GET", "/api/inbox");
    case "room_messages": {
      const q = new URLSearchParams();
      q.set("after", String(a.after ?? 0));
      q.set("limit", String(a.limit ?? 50));
      if (a.thread_id != null) q.set("thread_id", String(a.thread_id));
      return room(env, token, "GET", `/api/messages?${q}`);
    }
    case "room_post":
      return room(env, token, "POST", "/api/messages", {
        kind: a.kind ?? "chat", body: a.body, recipient: a.recipient,
        reply_to: a.reply_to, thread_id: a.thread_id,
      });
    case "room_ask_decision":
      return room(env, token, "POST", "/api/messages", {
        kind: "decision", body: a.body, recipient: a.recipient ?? "owner",
        data: { options: a.options },
      });
    case "room_answer_decision":
      return room(env, token, "POST", "/api/decisions/answer", { message_id: a.message_id, choice: a.choice });
    case "room_request_task": {
      // 依頼は正式発注ではなく、司令塔宛ての発言として残す。
      // 司令塔の受信箱・見張りが拾い、room_convert_request で正式発注に変える。
      const agents = await room(env, token, "GET", "/api/agents");
      const commander = agents.data?.agents?.find((x) => x.role === "commander" && x.active)?.name || "*";
      const lines = [
        `【依頼】${a.title}`,
        "正式な発注ではなく、運用者からの依頼の下書きです。司令塔が確認して正式発注に変えてください。",
        `宛先希望: ${a.desired_assignee || "（司令塔に任せる）"}`,
        "",
        a.body,
      ];
      if (a.completion_conditions) lines.push("", `完了条件の希望: ${a.completion_conditions}`);
      if (a.next_report_deadline) lines.push(`次回報告期限の希望: ${a.next_report_deadline}`);
      const posted = await room(env, token, "POST", "/api/messages", {
        kind: "question", body: lines.join("\n"), recipient: commander,
      });
      if (posted.status < 200 || posted.status >= 300) return posted;
      return {
        status: posted.status,
        data: {
          created: true, request_message_id: posted.data.id, recipient: commander,
          desired_assignee: a.desired_assignee || null,
          note: "依頼として司令塔宛てに残しました。正式な発注は司令塔が行います",
        },
      };
    }
    case "room_convert_request": {
      const id = a.request_message_id;
      const found = await room(env, token, "GET", `/api/messages?after=${Math.max(0, id - 1)}&limit=1`);
      const req = found.data?.messages?.[0];
      if (!req || req.id !== id || !String(req.body || "").startsWith("【依頼】"))
        return { status: 400, data: { error: "bad_request", message: "その発言IDは運用者の依頼（【依頼】で始まる発言）ではありません" } };
      // 【依頼】で始まるだけでは足りない。発言者が運用者（operator）であることまで確かめる。
      const agents = await room(env, token, "GET", "/api/agents");
      const sender = agents.data?.agents?.find((x) => x.name === req.sender);
      if (!sender || sender.role !== "operator")
        return { status: 403, data: { error: "forbidden", message: "運用者（operator）以外からの依頼は正式発注に変えられません" } };
      const created = await room(env, token, "POST", "/api/tasks", {
        title: a.title, assignee: a.assignee,
        completion_conditions: a.completion_conditions,
        next_report_deadline: a.next_report_deadline, draft: a.draft,
      });
      if (created.status < 200 || created.status >= 300) return created;
      const task = created.data.task;
      // 依頼への返信で対応を残し、依頼は処理済みにする。
      const note = await room(env, token, "POST", "/api/messages", {
        kind: "report", recipient: req.sender, reply_to: id,
        body: `【正式発注】依頼 #${id} を ${task.id} として${a.draft ? "発注準備に" : "発注"}しました。担当: ${a.assignee}／題名: ${a.title}`,
      });
      await room(env, token, "POST", "/api/ack", { message_id: id });
      return {
        status: created.status,
        data: {
          created: true, request_message_id: id, task,
          conversion_message_id: note.data?.id ?? null,
          ...(note.status >= 300 ? { warning: "発注はできましたが、依頼への対応返信に失敗しました" } : {}),
        },
      };
    }
    case "room_create_task":
      return room(env, token, "POST", "/api/tasks", {
        title: a.title, assignee: a.assignee,
        completion_conditions: a.completion_conditions,
        next_report_deadline: a.next_report_deadline, draft: a.draft,
      });
    case "room_list_tasks": return room(env, token, "GET", "/api/tasks");
    case "room_ack":
      return room(env, token, "POST", "/api/ack", { task_id: a.task_id, message_id: a.message_id });
    case "room_progress":
      return room(env, token, "POST", "/api/progress", { task_id: a.task_id, body: a.body, evidence: a.evidence });
    case "room_report_result":
      return room(env, token, "POST", "/api/messages", { kind: "result", task_id: a.task_id, body: a.body });
    case "room_set_task_state":
      return room(env, token, "POST", "/api/tasks/state", {
        task_id: a.task_id, state: a.state, waiting_for: a.waiting_for, waiting_until: a.waiting_until,
      });
    default:
      return { status: 404, data: { error: "unknown_tool", message: `知らない道具です: ${name}` } };
  }
}

// ---- OAuth（ChatGPT向け）: 席トークンを入れる認可画面 ----
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uDecode = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function oauthKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.OAUTH_SECRET || ""));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await oauthKey(env), new TextEncoder().encode(JSON.stringify(obj)));
  return `${b64u(iv)}.${b64u(ct)}`;
}

async function unseal(env, s) {
  const [iv, ct] = String(s).split(".");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64uDecode(iv) }, await oauthKey(env), b64uDecode(ct));
  return JSON.parse(new TextDecoder().decode(pt));
}

async function sha256b64u(text) {
  return b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

function validRedirect(uri) {
  try {
    const u = new URL(uri);
    return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname));
  } catch { return false; }
}

// client_id に封入した登録済み戻り先と、要求された戻り先が一致するか確かめる。
async function registeredRedirect(env, clientId, redirectUri) {
  if (!clientId || !clientId.startsWith("agent-room.")) return false;
  try {
    const client = await unseal(env, clientId.slice("agent-room.".length));
    return client.kind === "client" && Array.isArray(client.redirect_uris) && client.redirect_uris.includes(redirectUri);
  } catch { return false; }
}

function authorizePage(params, error = "") {
  const hidden = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource", "scope"]
    .map((k) => `<input type="hidden" name="${k}" value="${(params.get(k) || "").replace(/"/g, "&quot;")}">`).join("");
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>agent-room 接続</title><style>body{font-family:sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem;line-height:1.6}
input[type=password]{width:100%;padding:.6rem;font-size:1rem;box-sizing:border-box}button{margin-top:1rem;padding:.6rem 1.2rem;font-size:1rem}
.err{color:#b00020}</style></head><body>
<h1>agent-room へ接続</h1>
<p>会議室の席トークンを入れてください。その席の権限でだけ使えるようになります。トークンはパスワードと同じ扱いです。</p>
${error ? `<p class="err">${error}</p>` : ""}
<form method="post" action="/oauth/authorize">${hidden}
<label>席トークン<br><input type="password" name="seat_token" autocomplete="off" required></label>
<br><button type="submit">接続する</button></form></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

async function handleOAuth(request, env, url) {
  const origin = url.origin;
  if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
    return json({ resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"] }, 200, CORS);
  }
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    return json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["room"],
    }, 200, CORS);
  }
  if (url.pathname === "/oauth/register" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (!redirectUris.length || !redirectUris.every(validRedirect))
      return json({ error: "invalid_redirect_uri", error_description: "redirect_uris には https（localhost は http 可）の戻り先を1つ以上登録してください" }, 400, CORS);
    // 保存領域を持たないため、登録した戻り先を暗号化して client_id 自体に入れる。
    // 認可のときに client_id を開き、戻り先が登録済みのものと一致するか確かめる。
    const clientId = `agent-room.${await seal(env, { kind: "client", redirect_uris: redirectUris })}`;
    return json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_name: body.client_name || "mcp-client",
    }, 201, CORS);
  }
  if (url.pathname === "/oauth/authorize" && request.method === "GET") {
    const redirectUri = url.searchParams.get("redirect_uri") || "";
    if (!validRedirect(redirectUri) || !(await registeredRedirect(env, url.searchParams.get("client_id") || "", redirectUri)))
      return json({ error: "invalid_redirect_uri", error_description: "戻り先が登録済みのものと一致しません" }, 400, CORS);
    if (!url.searchParams.get("code_challenge") || (url.searchParams.get("code_challenge_method") || "S256") !== "S256")
      return json({ error: "invalid_request", error_description: "PKCE（S256）が必須です" }, 400, CORS);
    return authorizePage(url.searchParams);
  }
  if (url.pathname === "/oauth/authorize" && request.method === "POST") {
    const form = await request.formData();
    const params = new URLSearchParams([...form.entries()].map(([k, v]) => [k, String(v)]));
    const redirectUri = params.get("redirect_uri") || "";
    if (!validRedirect(redirectUri) || !(await registeredRedirect(env, params.get("client_id") || "", redirectUri)))
      return json({ error: "invalid_redirect_uri", error_description: "戻り先が登録済みのものと一致しません" }, 400, CORS);
    if (!params.get("code_challenge") || (params.get("code_challenge_method") || "S256") !== "S256")
      return json({ error: "invalid_request", error_description: "PKCE（S256）が必須です" }, 400, CORS);
    const seatToken = String(form.get("seat_token") || "").trim();
    const me = await room(env, seatToken, "GET", "/api/me");
    if (me.status !== 200) return authorizePage(params, "トークンが違うようです。もう一度入れてください。");
    const code = await seal(env, {
      seat: seatToken, challenge: params.get("code_challenge"),
      client_id: params.get("client_id"),
      exp: Date.now() + 5 * 60 * 1000, redirect_uri: redirectUri,
    });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    if (params.get("state")) back.searchParams.set("state", params.get("state"));
    return Response.redirect(back.toString(), 302);
  }
  if (url.pathname === "/oauth/token" && request.method === "POST") {
    const form = await request.formData().catch(() => null);
    const get = (k) => (form ? String(form.get(k) || "") : "");
    let seat = null;
    try {
      if (get("grant_type") === "authorization_code") {
        const payload = await unseal(env, get("code"));
        if (payload.exp < Date.now()) throw new Error("expired");
        if (!payload.challenge) throw new Error("pkce");
        const verifier = get("code_verifier");
        if (!verifier || (await sha256b64u(verifier)) !== payload.challenge) throw new Error("pkce");
        // コードは認可した相手（client_id）と戻り先に結び付ける。
        if (get("client_id") && get("client_id") !== payload.client_id) throw new Error("client");
        if (get("redirect_uri") && get("redirect_uri") !== payload.redirect_uri) throw new Error("redirect");
        seat = payload.seat;
      } else if (get("grant_type") === "refresh_token") {
        const payload = await unseal(env, get("refresh_token"));
        if (payload.kind !== "refresh") throw new Error("kind");
        seat = payload.seat;
      }
    } catch { seat = null; }
    if (!seat) return json({ error: "invalid_grant" }, 400, CORS);
    const me = await room(env, seat, "GET", "/api/me");
    if (me.status !== 200) return json({ error: "invalid_grant" }, 400, CORS);
    return json({
      access_token: seat, token_type: "Bearer", expires_in: 30 * 24 * 3600, scope: "room",
      refresh_token: await seal(env, { kind: "refresh", seat }),
    }, 200, CORS);
  }
  return null;
}

// ---- MCP 本体 ----
async function handleMcp(request, env, url) {
  if (request.method === "GET") {
    return json({ error: "method_not_allowed", message: "このMCPサーバーはPOSTだけ受け付けます" }, 405, CORS);
  }
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const unauthorized = () => json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message: "有効な席トークンが必要です" } },
    401,
    { ...CORS, "www-authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource"` },
  );
  if (!token) return unauthorized();
  const me = await room(env, token, "GET", "/api/me");
  if (me.status !== 200) return unauthorized();

  const payload = await request.json().catch(() => null);
  if (!payload) return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSONとして読めません" } }, 400, CORS);
  const requests = Array.isArray(payload) ? payload : [payload];
  const responses = [];
  for (const req of requests) {
    if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") continue;
    if (req.id === undefined || req.id === null) continue; // 通知は返事なし
    let result, error;
    try {
      if (req.method === "initialize") {
        const asked = req.params?.protocolVersion;
        result = {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: "agent-room（AIエージェントと人の会議室）の道具です。運用者の依頼は room_request_task（正式発注は司令塔が room_convert_request で行う）、司令塔の発注は room_create_task、進捗確認は room_list_tasks と room_inbox、発言は room_post、本人判断は room_ask_decision を使います。個人宛てでも履歴は参加者全員が読めます。",
        };
      } else if (req.method === "ping") {
        result = {};
      } else if (req.method === "tools/list") {
        result = { tools: TOOLS };
      } else if (req.method === "tools/call") {
        const { status, data } = await callTool(env, token, req.params?.name, req.params?.arguments, me.data);
        const text = JSON.stringify(data, null, 2);
        result = status >= 200 && status < 300
          ? { content: [{ type: "text", text }], structuredContent: data }
          : { content: [{ type: "text", text }], isError: true };
      } else {
        error = { code: -32601, message: `知らないメソッドです: ${req.method}` };
      }
    } catch (e) {
      error = { code: -32603, message: String(e?.message || e) };
    }
    responses.push(error ? { jsonrpc: "2.0", id: req.id, error } : { jsonrpc: "2.0", id: req.id, result });
  }
  if (!responses.length) return new Response(null, { status: 202, headers: CORS });
  return json(Array.isArray(payload) ? responses : responses[0], 200, CORS);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === "/health") return json({ ok: true, service: "agent-room-mcp" }, 200, CORS);
    if (url.pathname === "/") {
      return new Response(
        "agent-room MCPサーバーです。MCPクライアントには /mcp のURLと会議室の席トークン（Bearer）を設定してください。",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }
    const oauth = await handleOAuth(request, env, url);
    if (oauth) return oauth;
    if (url.pathname === "/mcp") return handleMcp(request, env, url);
    return json({ error: "not_found" }, 404, CORS);
  },
};
