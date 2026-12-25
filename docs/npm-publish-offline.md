# 不挂梯子把 dsh-elysia-memory 推到 npm

这份文档只回答一件事：**这台机器连不上 `registry.npmjs.org` 的前提下，怎么把包发出去。**

所有结论都是 2026-11-26 在你这台机器上实测的，不是照抄文档。

---

## 一、先看清路况

```
curl -m 12 -o NUL -w "%{http_code} %{time_total}s" <URL>
```

| 目标 | 结果 | 说明 |
|---|---|---|
| `registry.npmjs.org/-/ping` | **000 / 12s**（12 次全超时） | 主域名几乎不可达 |
| `registry.npmjs.com/-/ping` | **200 / 2–4s**，命中率约 1/4 | 同一套后端的另一个域名 |
| `registry.npmjs.com/<包名>` | 404 / 2.2s | 服务端真的答了 → **读通** |
| `PUT registry.npmjs.com/-/user/org.couchdb.user:probe` | **400 + `{"ok":false,"error":"child \"password\" is required"}`** | 业务错误 = **写也通**，只是没带密码 |
| `www.npmjs.com` | 000 / 12s | 网页打不开 |
| `registry.npmmirror.com/npm/latest` | 200 / 300–400ms | 镜像稳定，但**只读，推不上去** |

结论三条：

1. **`.com` 和 `.org` 不是两个仓库**，是同一个 npm registry 的两个域名，读写等价。这条线路上 `.com` 明显更容易连上。
2. 但 `.com` 是**概率性通断**，同一分钟里有时 200 有时超时。所以重试不是优化，是前提。
3. **网页打不开不影响发布**。`npm login --auth-type=legacy` 只往 registry 发一个 PUT，不碰 `www.npmjs.com`。

---

## 二、最短路径（三步）

### 0. 备一个能跑的 npm

这台机器 PATH 里没有 npm。已经装好了：

```
C:\Users\123\.dsh\tools\npm\bin\npm-cli.js      # npm 12.2.3，从 npmmirror 拉的
```

调用方式：`node C:\Users\123\.dsh\tools\npm\bin\npm-cli.js <命令>`

下面所有命令都用 `scripts/publish-npm.mjs` 包好了，它会自动找这份 npm。

### 1. 登录拿 token

```
node scripts/publish-npm.mjs --login
```

- 走 `--auth-type=legacy`：输入用户名 + 密码（+ 2FA 码），拿回的 token 写进 `~/.npmrc`
- **不需要打开 npm 网页**
- 如果卡在超时，直接重跑——线路抖，第二次往往就过了

### 2. 预检

```
node scripts/publish-npm.mjs
```

它会做五件事：读包信息 → 探线路（ping / 包名 / whoami，各带重试）→ 打包 → 报体积，不做任何写入。

想发**轻量版**（1.37 MB，见第四节）：`node scripts/publish-npm.mjs --lite`

### 3. 发

```
node scripts/publish-npm.mjs --go
```

脚本内置了 `--fetch-retries=10 --fetch-timeout=180000`。第一次就成功是运气，第三次成功是常态。

账号开了 auth-and-writes（2FA 强制）时加：`--go --otp=你的六位码`

---

## 三、包体积才是真正的坎

npm 发布是**一次 PUT**：把 tarball 用 base64 塞进 packument 的 `_attachments`。

| 包 | tarball | PUT body（base64 后） |
|---|---|---|
| 全量 | 6.68 MB | **约 8.9 MB** |
| `--lite` | 1.37 MB | 约 1.8 MB |

这条线路是概率性的：单次请求越久，中途被掐掉的概率越高。8.9 MB 一次走完基本靠碰；1.8 MB 就踏实多了。

7 MB 的构成很集中——13 个角色的音色参考音频：

```
voices/{aponia,eden,griseo,hua,kalpas,kevin,kosma,mei,mobius,pardofelis,sakura,su,vill-v}/ref.wav
```

`--lite` 把它们临时从 `files` 里摘掉（打完自动还原 `package.json`，已实测逐字节还原）。副作用是**优雅的**：`lib/voices.js` 的 `usableOf()` 找不到参考音频时按钮会灰掉并说明原因，插件照常工作，只是少了「装完就能念」。

建议顺序：**先 `--lite` 把整条链路验通**（证明 token、权限、反代都对了），再发全量。

---

## 四、token 的三种类型，对应三种 403

你之前踩过的两次 403 都是这一类问题，不是网络：

| token 类型 | 前缀 | 能发吗 | 典型报错 |
|---|---|---|---|
| **Granular Access Token** | `npm_` | 只有勾了 `Read and write` + 包权限才行 | `403 You do not have permission to publish` |
| **Automation Token** | `npm_` | 能，且**绕过 2FA** | 无（这是最省事的选法） |
| **Classic Token（Publish）** | 40 位十六进制 | 能 | 无 |

拿 token 的页面（打不开就换出口拿一次，长期有效）：

```
https://www.npmjs.com/settings/~/tokens/new
```

选 **Automation**，不要选 Automation 之外的 Granular（后者默认不含 publish 权限）。

---

## 五、`.com` 也不通的时候：反代

如果哪天 `.com` 也彻底断了，唯一的正解是把「出网」这一步外包给一台能出网的机器。

### 方案 A：Cloudflare Worker（免费，2 分钟）

`wrangler.toml` 不需要，网页版 Workers 里新建一个，贴这段：

```js
export default {
  async fetch(request) {
    const url = new URL(request.url)
    const target = 'https://registry.npmjs.org' + url.pathname + url.search

    const headers = new Headers(request.headers)
    headers.set('host', 'registry.npmjs.org')
    // 这几个头会把上游的签名校验弄乱
    for (const h of ['cf-connecting-ip', 'cf-ray', 'cf-visitor', 'cf-ipcountry']) headers.delete(h)

    const init = {
      method: request.method,
      headers,
      redirect: 'manual'
    }
    // GET/HEAD 不能带 body
    if (!['GET', 'HEAD'].includes(request.method)) init.body = request.body

    const res = await fetch(target, init)
    const out = new Headers(res.headers)
    out.delete('content-encoding')   // 让 Worker 自己处理压缩
    return new Response(res.body, { status: res.status, headers: out })
  }
}
```

两个坑：

- `workers.dev` 的子域在国内经常被墙。**绑一个自己的域名**（Cloudflare 免费套餐支持）才稳。
- 别开缓存。发布是写操作，读到旧的 packument 会让你以为没发上去。

然后：

```
node scripts/publish-npm.mjs --go --registry=https://npm.你的域名.com
```

注意：**token 是跟着 registry 域名走的**。换了反代地址要重新 `--login`（或把 `~/.npmrc` 里的 `//registry.npmjs.org/:_authToken=` 那行的域名改成反代域名）。

### 方案 B：国内云函数（阿里云 FC / 腾讯云 SCF）

国内云的国际出口到 npm 是通的。Node 18+ 运行时，入口写成转发即可：

```js
// 阿里云 FC，HTTP 触发器
const https = require('node:https')

exports.handler = async (req, resp) => {
  const path = req.path || '/'
  const query = req.queries ? new URLSearchParams(req.queries).toString() : ''
  const method = (req.method || 'GET').toUpperCase()
  const body = req.body ? Buffer.from(req.body, req.isBase64Encoded ? 'base64' : 'utf8') : null

  const headers = { ...req.headers, host: 'registry.npmjs.org' }
  delete headers['content-length']
  delete headers['accept-encoding']   // 自己不解压，直接透传

  const upstream = await new Promise((resolve, reject) => {
    const r = https.request(
      { host: 'registry.npmjs.org', path: path + (query ? '?' + query : ''), method, headers },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      }
    )
    r.on('error', reject)
    if (body && body.length) r.write(body)
    r.end()
  })

  resp.setStatusCode(upstream.status)
  for (const [k, v] of Object.entries(upstream.headers)) {
    if (!['content-encoding', 'transfer-encoding', 'connection'].includes(k.toLowerCase())) resp.setHeader(k, v)
  }
  resp.send(upstream.body)
}
```

腾讯云 SCF 的 HTTP 触发器把 `req`/`resp` 换成 `event`/`context` 那套写法，逻辑一样。

云函数有响应体上限（FC 默认 6 MB，SCF 6 MB），所以**走反代时用 `--lite`**，别发全量。

### 方案 C：离机发（最省事，零配置）

产物已经在插件目录里：

```
dsh-elysia-memory-2.23.0.tgz        6.68 MB
dsh-elysia-memory-2.23.0-lite.tgz   1.37 MB
```

拷到任何一台能上网的机器（手机热点、公司网、朋友的电脑），那边：

```bash
npm login                      # 那台机器能连 registry，普通 login 就行
npm publish dsh-elysia-memory-2.23.0-lite.tgz --access public
```

**手机热点值得先试**：移动网络出口到 npm 的成功率常常比家宽高得多，而且不算挂梯子。

---

## 六、发完之后怎么验

`www.npmjs.com` 打不开没关系，直接问 registry：

```
node scripts/publish-npm.mjs            # 看「包名」那行变成「已存在，已发布 N 个版本」
```

或者用镜像（它稳，而且会同步官方的新版本，通常几分钟内）：

```
curl -s https://registry.npmmirror.com/dsh-elysia-memory | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(Object.keys(JSON.parse(s).versions)))"
```

镜像上能看到新版本号 = 官方那边确实收到了。

---

## 七、两条不能忘的硬规矩

1. **版本号不可撤销。** 发出去的版本 24 小时后就只能 `deprecate`，删不掉。每次发之前先改 `package.json` 的 `version`——脚本会提前告诉你「这个版本已经发过了」，但改版本号这件事得你来。
2. **同一台机器别混用 registry。** 装包用 `npmmirror`（快），发版必须用官方（`.com`）。`~/.npmrc` 里给两个域名各写一行，互不干扰：

```
registry=https://registry.npmmirror.com

//registry.npmjs.com/:_authToken=npm_xxxxxxxx
//registry.npmjs.org/:_authToken=npm_xxxxxxxx
```

同一个 token 两个域名都认（它们共享账号系统），所以两行写一样就行。

---

## 快速照抄

```powershell
$node = "C:\Users\123\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
cd C:\Users\123\Documents\deepseek-harness\default-workspace\plugins\dsh-shared-memory

& $node scripts/publish-npm.mjs --login     # 1. 拿 token（不开网页）
& $node scripts/publish-npm.mjs --lite      # 2. 预检轻量版，看线路通不通
& $node scripts/publish-npm.mjs --go --lite # 3. 先发轻量版验证权限
& $node scripts/publish-npm.mjs             # 4. 确认已存在，再改 version 发全量
```
