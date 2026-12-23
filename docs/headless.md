# Helix Try 调用契约 · v1

**分工**　工作站用 FlowUs CLI 直连读项目、写正文、状态、附件和索引。新增节点及其来源、编号和下级链接交给本接口。不要自行改号、修历史关系、复制模板或打开画布。所有定位使用带连字符的页面 UUID。FlowUs 是唯一业务数据源。

## 一次性准备

- 工作站只需要 Node.js 24 和仓库的 `ops/helix.mjs`，无 npm 依赖。用 `umask 077; openssl rand -hex 32 > ~/.helix-token` **首次**生成独立随机密钥。用 `tr -d '\n' < ~/.helix-token | openssl dgst -sha256` 取末尾 64 位摘要给管理员。不要传递明文、复用浏览器密码或把密钥放入命令参数。
- 画布服务默认关闭机器入口。管理员沿用现有单进程 Node 24 服务、FlowUs 授权、项目总表及 `FLOWUS_EXPERIMENT_TEMPLATE_ID`。实验表必须有同表「来源实验」「下级实验」。首次在服务器执行 `mkdir -m 700 machine-state && node server/receipts.mjs --init machine-state/requests.db`。让服务用户独占可写目录。配置 `HELIX_MACHINE_CONFIG_FILE` 指向只读 JSON 文件，例如：

```json
{
  "tokenHash": "<64位小写十六进制摘要>",
  "receipts": "/state/requests.db",
  "scopes": {
    "00000000-1111-4111-8111-000000000001": {
      "slug": "demo",
      "actions": ["capabilities","graph","plan","commit","status","recover"],
      "renumber": false
    }
  },
  "templates": {}
}
```

- Compose 可将文件放在已有的 `./secrets/machine.json`，为 helix 服务增加环境变量 `HELIX_MACHINE_CONFIG_FILE: /run/secrets/machine.json` 和可写卷 `./machine-state:/state`。直接运行则改用实际绝对路径。替换示例项目 ID 与简写，改简写时同步配置。按项目缩减 actions，`recover` 也能写入。明确允许必要的旧页前缀调整才设 `renumber: true`。同一密钥共享这些授权。配置在启动时加载。不要多实例运行、清空、回滚或重建请求凭据文件。若丢失凭据，停写并人工查账。
- 跨主机推荐 SSH 隧道 `ssh -N -L 127.0.0.1:13000:127.0.0.1:3000 canvas-host`。也可用受信 HTTPS 基址，代理保留 Authorization、禁记请求头和正文。CLI 向基址下 `/machine/v1/<动作>` POST JSON，不跟随跳转，不带 Cookie。

### 可选的总表动态授权

默认仍用上面的 UUID 白名单。若要覆盖现有和未来所有合法项目，显式设置服务端 `FLOWUS_PROJECTS_DATABASE_ID` 为项目总表 UUID，保留原 tokenHash、receipts、templates，把配置中的 scopes 替换为以下两个字段。

```json
{
  "databaseScope": {
    "actions": ["capabilities","graph","plan","commit","status","recover"],
    "renumber": true
  },
  "scopes": {}
}
```

此密钥将有权在总表内各项目创建和确认改号，授权持续到撤销或修改配置。动态模式下 scopes 是**可选例外**，不填 slug。用 `"<项目UUID>":{"actions":[]}` 禁用，或用 `{"actions":["capabilities","graph"]}` 限制为只读。例外和总表权限取交集，例外省略 renumber 时禁止改号。已有 PROJECT_IDS 仍是额外上限，非空时不会自动放行清单以外的项目。浏览器权限不变。

请求仍传 projectId，不传 slug。每次调用实时查询总表并核对唯一简写、直属实验表与关联，新增和改简写无需重启。项目被归档、删除、移出总表或表归属不符时拒绝访问，包括历史 status、recover 与重放。改简写后旧预演可能失效，请重新核对。服务端只使用既有 FlowUs 授权，可见性变化和额外查询会影响可用性及延迟。

## 工作站调用

以下在仓库根目录运行，样例使用合成 ID。用一个新的稳定 requestId 标识一次业务意图，持久保留原始请求。16–100 位字母、数字、下划线或短横线。title 是单行无编号标题，1–300 字符。sourceIds 为 0–100 个不同的同表页面 ID，顺序无关。空数组新增起点，单来源推进或分叉，多来源合流。

```sh
export HELIX_TOKEN_FILE="$HOME/.helix-token" HELIX_URL=http://127.0.0.1:13000
umask 077
echo '{"projectId":"00000000-1111-4111-8111-000000000001"}' | node ops/helix.mjs capabilities
echo '{"projectId":"00000000-1111-4111-8111-000000000001"}' | node ops/helix.mjs graph
cat > intent.json <<'JSON'
{"projectId":"00000000-1111-4111-8111-000000000001","requestId":"demo-request-0001","title":"温度验证","sourceIds":["00000000-1111-4111-8111-000000000006"],"template":"stage"}
JSON
node ops/helix.mjs plan < intent.json > plan.json
cat plan.json
```

`capabilities` 返回 version、actions、renumber、已配置模板类型。要求 version 为 1。`graph` 实时读取 databaseId、nodes（含 id、title、number、sourceIds、revision）、待改号 changes、临时副本数 pendingCopies 和原生配对标志 paired。`plan` 不写入、不占用请求 ID。仅在 state=planned、canCommit=true、existing 为空，且已逐项核对 changes（id、oldNumber、oldTitle、newNumber、newTitle）只含必要编号变化后，提交同一意图和 approval。existing 是新增前已有的不一致，changes 是新增后相对原图的全部差异。示例用 jq，默认只批准零改号。

```sh
jq -e '.state=="planned" and .canCommit and .existing==[] and .changes==[]' plan.json &&
  jq --slurpfile p plan.json '. + {approval:$p[0].approval}' intent.json | node ops/helix.mjs commit
jq '{projectId,requestId}' intent.json | node ops/helix.mjs status
# 仅在下表允许时恢复同一请求
jq '{projectId,requestId}' intent.json | node ops/helix.mjs recover
```

成功回执示例（合成）：

```json
{"projectId":"00000000-1111-4111-8111-000000000001","databaseId":"00000000-1111-4111-8111-000000000002","requestId":"demo-request-0001","number":"2","title":"2. 温度验证","sourceIds":["00000000-1111-4111-8111-000000000006"],"template":"stage","changes":[],"nodeId":"00000000-1111-4111-8111-000000000007","state":"completed","reconciled":true}
```

## 恢复决策

stdout 始终读取 JSON。退出 0 表示正常响应，1 表示服务错误或待处理回执，2 表示本地或传输问题。先检查 state 和 code。禁止按 HTTP 409/503 盲重试。

| 状态或 code | 动作 |
|---|---|
| completed | 已核验编号、来源和相关下级。按 nodeId 继续。status 和重复提交返回历史回执，最新图另查 graph。 |
| TRANSPORT_UNKNOWN、UNAVAILABLE、响应丢失 | 先 status。not_submitted 表示凭据库尚无提交记录，可用同一 ID 和原参数重新预演核对。首次接受提交时永久绑定参数。 |
| partial + RECONCILE_PENDING、PAIR_PENDING、COPY_PENDING | 保留 nodeId，退避后 recover。只续接或核验，绝不重新复制。多次未完成转人工。 |
| unknown + COPY_UNKNOWN | 只用 recover 查找原副本。仍未知则停止并人工检查，禁止换 ID 重建。 |
| STALE_PLAN | 旧确认失效，重新 plan 和核对。GRAPH_CHANGED、COPY_CHANGED、PENDING_COPY、GRAPH_CONFLICT、EXISTING_DRIFT、EXISTING_LINK_DRIFT（来源已有下级不一致）、MISSING_REVISION 需人工核对图或副本，已有节点不得重建。 |
| UNAUTHORIZED、FORBIDDEN、RENUMBER_FORBIDDEN、PROJECT_CHANGED、PROJECT_UNAVAILABLE | 检查密钥、授权、简写和项目归属。REQUEST_MISMATCH 查原请求，不得替换参数。 |
| CLI_INPUT、INVALID_INPUT、TEMPLATE_UNCONFIGURED、INVALID_TEMPLATE_OR_SOURCE | 检查环境、JSON、来源、模板权限、版本和栏目。任何未知错误停写。 |

## 模板 v1

普通 `stage` 需要唯一「本阶段问题聚焦」（或「本轮聚焦问题」）和「下一阶段聚焦问题」标题。可选配置 `templates.try_start`、`templates.try_finish` 为模板页 UUID。New Start 也用 try_start，可有父节点。约定特殊页保留唯一顶层标题块 **Helix Try Start** 或 **Helix Try Finish**，普通页勿使用这些保留标记。有聚焦栏则沿用普通规则，缺本轮栏时在标记下插入各来源引述，缺下一阶段栏时下游只引用指向标记的原生链接。零来源不插引述。所有类型共用同一实验表、来源及 N2 编号。

验证命令 `node --test test/headless.test.mjs`。CLI、HTTP 和本地凭据库实跑，FlowUs 为模拟数据。真实模板、远程代理、FlowUs 权限及原生配对延迟仍需隔离联调。FlowUs 无跨页事务，遇到外部并发编辑可能部分成功。
