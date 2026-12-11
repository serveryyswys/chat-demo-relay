/**
 * chat-demo 网页中转 · Cloudflare Worker
 *
 * 用途：纯前端站点在国内无法直接读取网页（跨域 + 公共阅读器被污染），
 * 由这个 Worker 代取一次，再带 CORS 头返回给浏览器。
 *
 * 部署后把地址填进「设置 → 模型谱 → 搜索 → 网页代理地址」，例如
 *   https://apifetch.xclcs.top
 *
 * 接口（仅 GET / HEAD，均带 CORS）：
 *   /?ping=1                  健康检查，返回 pong
 *   /?q=<关键词>&format=rss   代理 Bing 的 RSS 检索结果
 *   /?url=<编码后的网址>       取该页面的纯文本正文
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 单次上游请求超时 */
const TIMEOUT_MS = 12_000
/** 原始 HTML 只处理前 512KB，避免正则拖垮 CPU */
const MAX_HTML = 512 * 1024
/** 返回给前端的正文上限，前端还会再截一次 */
const MAX_TEXT = 12_000
/** 允许的端口，防止被拿去扫本机或内网服务 */
const ALLOWED_PORTS = new Set(['', '80', '443', '8080', '8443'])

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Accept, Content-Type',
  'Access-Control-Max-Age': '86400',
  'X-Content-Type-Options': 'nosniff',
}

const reply = (body, status = 200, type = 'text/plain; charset=utf-8') =>
  new Response(body, { status, headers: { ...CORS, 'Content-Type': type } })

const isPrivateHost = (hostname) => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) {
    return true
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    return true
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    if (a === 0 || a === 10 || a === 127) {
      return true
    }
    if (a === 169 && b === 254) {
      return true
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return true
    }
    if (a === 192 && b === 168) {
      return true
    }
    if (a === 100 && b >= 64 && b <= 127) {
      return true
    }
    return false
  }
  if (host.includes(':')) {
    return (
      host === '::1' ||
      host === '::' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe80')
    )
  }
  return false
}

/** 只放行公网 http/https，且端口在允许列表里 */
const checkTarget = (raw) => {
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, reason: '网址格式不正确' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: '只支持 http 与 https' }
  }
  if (!ALLOWED_PORTS.has(parsed.port)) {
    return { ok: false, reason: `不允许访问端口 ${parsed.port}` }
  }
  if (isPrivateHost(parsed.hostname)) {
    return { ok: false, reason: '不允许访问本机或内网地址' }
  }
  return { ok: true, url: parsed.toString() }
}

const decodeEntities = (text) =>
  text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))

/** 去掉导航、脚本与样式，把 HTML 压成可读文本 */
const htmlToText = (html) => {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  let body = html.slice(0, MAX_HTML)
  body = body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // 标题单独回填，head 里的 title 与 meta 不再重复出现
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<(script|style|noscript|template|svg|canvas|iframe|object)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|header|footer|aside|form|button)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre|td)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  body = decodeEntities(body)
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const head = title ? `${decodeEntities(title[1]).trim()}\n\n` : ''
  const text = `${head}${body}`.trim()
  if (!text) {
    return ''
  }
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n…（已截断）` : text
}

const upstream = async (target, accept) => {
  try {
    return await fetch(target, {
      headers: {
        'User-Agent': UA,
        Accept: accept,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** 关键词检索：借 Bing 的 RSS，格式稳定且无需 Key */
const search = async (keyword) => {
  const query = keyword.trim().slice(0, 200)
  if (!query) {
    return reply('缺少关键词', 400)
  }
  const target = `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss`
  const result = await upstream(target, 'application/rss+xml, application/xml;q=0.9, */*;q=0.8')
  if (!result || result.error) {
    return reply(`检索失败：${result?.error ?? '上游无响应'}`, 502)
  }
  if (!result.ok) {
    return reply(`检索失败：上游返回 ${result.status}`, 502)
  }
  const xml = await result.text()
  if (!/<rss|<channel/i.test(xml)) {
    return reply('检索失败：上游未返回 RSS', 502)
  }
  return reply(xml, 200, 'application/rss+xml; charset=utf-8')
}

/** 正文读取：取页面并压成纯文本 */
const read = async (raw) => {
  const checked = checkTarget(raw)
  if (!checked.ok) {
    return reply(`读取失败：${checked.reason}`, 400)
  }
  const result = await upstream(
    checked.url,
    'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8'
  )
  if (!result || result.error) {
    return reply(`读取失败：${result?.error ?? '上游无响应'}`, 502)
  }
  if (!result.ok) {
    return reply(`读取失败：网页返回 ${result.status}`, 502)
  }
  const type = (result.headers.get('content-type') || '').toLowerCase()
  const text = await result.text()
  if (type.includes('html') || /<html|<!doctype html/i.test(text.slice(0, 512))) {
    const extracted = htmlToText(text)
    return extracted ? reply(extracted) : reply('读取失败：页面没有可提取的正文', 502)
  }
  const plain = text.slice(0, MAX_TEXT).trim()
  return plain ? reply(plain) : reply('读取失败：页面内容为空', 502)
}

export default {
  async fetch(request) {
    const url = new URL(request.url)
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS })
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return reply('只支持 GET', 405)
    }
    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers: CORS })
    }

    const params = url.searchParams
    if (params.get('ping')) {
      return reply('pong')
    }
    const keyword = params.get('q')
    if (keyword !== null) {
      return search(keyword)
    }
    const target = params.get('url')
    if (target) {
      return read(target)
    }
    return reply('用法：/?q=关键词&format=rss 或 /?url=https%3A%2F%2Fexample.com', 200)
  },
}
