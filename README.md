# chat-demo-relay

给 [chat-demo](https://github.com/serveryyswys/deepseek-chat-demo) 用的网页中转，
一个文件、零依赖的 Cloudflare Worker。

## 为什么需要它

chat-demo 是纯前端站点，浏览器直连别的站点会被跨域拦掉，所以「读取网页正文」
和「本地搜索」都需要一个中转。国内网络下：

- `r.jina.ai` 被 DNS 污染，TCP 都建不起来；
- 免费公共 CORS 中转已全部关停或收费（allorigins 403、cors.lol 401、cors.eu.org 429）。

于是把中转放到 Cloudflare Workers：免费额度够个人用，国内可直连 `*.workers.dev`，
绑自定义域名后更稳。

## 接口

| 请求 | 返回 |
| --- | --- |
| `/?ping=1` | `pong`，健康检查 |
| `/?q=关键词&format=rss` | Bing 的 RSS 检索结果（XML） |
| `/?url=https%3A%2F%2Fexample.com` | 该页面的纯文本正文 |

全部带 `Access-Control-Allow-Origin: *`，只接受 `GET` / `HEAD`。

## 部署

### 方式一：网页粘贴

1. 打开 <https://dash.cloudflare.com> → Workers & Pages → Create → Worker。
2. 把 `src/index.js` 的内容整体粘贴进去，Deploy。
3. 记下地址，例如 `https://chat-demo-relay.xxx.workers.dev`。

### 方式二：wrangler

```bash
npm install
npx wrangler login
npx wrangler deploy
```

### 方式三：Git 集成 / 平台自动部署

把仓库连到支持 wrangler 的平台（Cloudflare Workers Builds 或别的 CI），表单这样填：

| 字段 | 值 |
| --- | --- |
| 构建命令 | `npm ci`（没有锁文件时用 `npm install`） |
| 部署命令 | `npx wrangler deploy` |
| 预览命令 | `npm run preview`（= `npx wrangler preview`，与官网默认值一致） |

`wrangler preview` 在 wrangler 4 里仍然存在，只是语义换成了「创建 Preview 部署」（open beta）：它会建一套独立的 Preview 资源和 Preview URL。如果更想要一条 Version URL，就把预览命令换成 `npx wrangler versions upload`。

Cloudflare 自家的 Workers Builds 会代为创建令牌：勾选「将自动创建新令牌」，
令牌名称随便填，不必自己生成；它的权限已覆盖 Workers Scripts 与 Workers Routes 编辑。

不是 Cloudflare 官方构建时，还要补两个环境变量，否则 `wrangler deploy` 无法认证：

- `CLOUDFLARE_API_TOKEN`：权限给 Workers Scripts:Edit；要顺带绑自有域名，再加该 Zone 的 DNS 与 Workers Routes 编辑权限。
- `CLOUDFLARE_ACCOUNT_ID`：控制台首页右侧能复制。

仓库里有 `.node-version`（22），构建环境会据此选 Node；wrangler 4 最低要求 20。

首次部署请保持 `wrangler.toml` 里的 `routes` 为注释状态，先拿到 `*.workers.dev` 地址。

### 绑定自定义域名

域名必须已托管在同一个 Cloudflare 账号。改 `wrangler.toml` 里的 `routes`：

```toml
routes = [
  { pattern = "apifetch.xclcs.top", custom_domain = true }
]
```

再执行一次 `npx wrangler deploy`，Cloudflare 会自动建 DNS 记录并发证书。

## 在 chat-demo 里启用

设置 → 模型谱 → 搜索 → 网页代理地址，填 `https://apifetch.xclcs.top`。
留空则回退到同源转发与 `r.jina.ai`。

## 安全边界

- 只代理 `http` / `https`，端口限 `80/443/8080/8443`。
- 拒绝 `localhost`、`*.local`、`*.internal` 与私有网段字面量，
  读写内网需要靠 Cloudflare 侧无法路由到你内网兜底。
- 单次上游请求 12 秒超时，HTML 只处理前 512KB，正文回传上限 12000 字。
- 不落盘、不记录正文；`observability` 只保留请求元数据。

**注意**：`Access-Control-Allow-Origin: *` 意味着任何站点都能调用它。
如果你不想被当成免费代理，把 `CORS` 里的 `*` 改成自己的站点域名，
例如 `https://deepseek.xclcs.top`，并只在前端用同域请求。

## 许可证

MIT
