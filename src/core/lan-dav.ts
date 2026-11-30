import { createHash, timingSafeEqual, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer as createHttpServer, type RequestListener, type Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { networkInterfaces } from 'node:os'
import type { Duplex } from 'node:stream'
import { davServerDefaults, handleDavRequest } from './dav-server.js'
import { errorMessage } from './errors.js'
import type { Logger } from './log.js'

export interface LanDavSettings {
  enabled: boolean
  protocol: 'http' | 'https'
  host: string
  port: number
  certPath: string
  keyPath: string
}

export interface LanDavConfig extends LanDavSettings {
  password: string
}

export const lanDavDefaults: LanDavSettings = { enabled: false, protocol: 'https', host: '', port: 18007, certPath: '', keyPath: '' }
export const lanDavUser = 'kura'

export function lanDavAddresses(): string[] {
  return [...new Set(Object.values(networkInterfaces()).flat().flatMap((entry) => {
    if (!entry || entry.internal || entry.family !== 'IPv4') return []
    const [first, second] = entry.address.split('.').map(Number)
    return first === 10 || (first === 172 && second! >= 16 && second! <= 31) || (first === 192 && second === 168)
      ? [entry.address]
      : []
  }))].sort()
}

function lanDavTls({ host, certPath, keyPath }: LanDavSettings): { cert: Buffer; key: Buffer } {
  if (!certPath || !keyPath) throw new Error('启用 HTTPS 前需填写证书和私钥路径')
  const cert = readFileSync(certPath)
  const key = readFileSync(keyPath)
  const leaf = new X509Certificate(cert)
  if (!leaf.checkIP(host)) throw new Error('HTTPS 证书的 IP 地址与所选局域网地址不匹配')
  if (Date.now() < Date.parse(leaf.validFrom) || Date.now() > Date.parse(leaf.validTo)) throw new Error('HTTPS 证书不在有效期内')
  return { cert, key }
}

export class LanDavServer {
  private active?: { server: Server; sockets: Set<Duplex>; url: string }

  constructor(
    private readonly upstream: () => Promise<string>,
    private readonly log?: Logger,
  ) {}

  get url(): string {
    return this.active?.url ?? ''
  }

  async start(config: LanDavConfig): Promise<void> {
    if (this.active) throw new Error('局域网 WebDAV 已在运行')
    const { host, port, protocol, password } = config
    if (protocol !== 'http' && protocol !== 'https') throw new Error('请选择 HTTP 或 HTTPS')
    if (!lanDavAddresses().includes(host)) throw new Error('请选择本机当前可用的局域网 IPv4 地址')
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('局域网端口不合法')
    if (password.length < 16 || Buffer.byteLength(password) > 200) throw new Error('共享密码至少 16 个字符，最多 200 字节')
    const expected = createHash('sha256').update(lanDavUser + ':' + password).digest()
    const authorityWithPort = host + ':' + port
    const authority = port === (protocol === 'https' ? 443 : 80) ? host : authorityWithPort
    const base = protocol + '://' + authority
    const listener: RequestListener = (req, res) => {
      const origin = req.headers.origin
      const site = req.headers['sec-fetch-site']
      if ((req.headers.host !== authority && req.headers.host !== authorityWithPort) || (origin && origin !== base) ||
          (site && site !== 'same-origin' && site !== 'none')) {
        res.writeHead(403).end()
        return
      }

      const authorization = /^Basic ([A-Za-z0-9+/=]{1,512})$/i.exec(req.headers.authorization ?? '')
      const credentials = authorization ? Buffer.from(authorization[1]!, 'base64') : Buffer.alloc(0)
      const supplied = createHash('sha256').update(credentials).digest()
      if (!timingSafeEqual(supplied, expected)) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="Kura WebDAV", charset="UTF-8"', 'cache-control': 'no-store' }).end()
        return
      }
      delete req.headers.authorization
      void handleDavRequest(req, res, { limits: () => davServerDefaults, upstream: this.upstream, log: this.log })
        .catch((error) => {
          this.log?.warn('局域网 WebDAV 请求失败', { err: errorMessage(error) })
          if (res.headersSent) res.destroy()
          else res.writeHead(500).end()
        })
    }
    const options = { requestTimeout: 0 }
    const server = protocol === 'https'
      ? createHttpsServer({ ...options, ...lanDavTls(config), minVersion: 'TLSv1.2' }, listener)
      : createHttpServer(options, listener)
    const sockets = new Set<Duplex>()
    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    server.headersTimeout = 30_000
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen({ host, port, exclusive: true }, () => {
        server.off('error', reject)
        server.on('error', (error) => this.log?.warn('局域网 WebDAV 监听失败', { err: errorMessage(error) }))
        resolve()
      })
    })
    this.active = { server, sockets, url: base + '/' }
  }

  async close(): Promise<void> {
    const active = this.active
    if (!active) return
    this.active = undefined
    await new Promise<void>((resolve) => {
      active.server.close(() => resolve())
      for (const socket of active.sockets) socket.destroy()
    })
  }
}
