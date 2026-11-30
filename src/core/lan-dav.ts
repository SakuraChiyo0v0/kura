import { createHash, timingSafeEqual, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import { networkInterfaces } from 'node:os'
import type { Duplex } from 'node:stream'
import { davServerDefaults, handleDavRequest } from './dav-server.js'
import { errorMessage } from './errors.js'
import type { Logger } from './log.js'

export interface LanDavSettings {
  enabled: boolean
  host: string
  port: number
  certPath: string
  keyPath: string
}

export interface LanDavConfig extends LanDavSettings {
  password: string
}

export const lanDavDefaults: LanDavSettings = { enabled: false, host: '', port: 18007, certPath: '', keyPath: '' }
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
    const { host, port, certPath, keyPath, password } = config
    if (!lanDavAddresses().includes(host)) throw new Error('请选择本机当前可用的局域网 IPv4 地址')
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('局域网端口不合法')
    if (!certPath || !keyPath) throw new Error('启用局域网共享前需填写 HTTPS 证书和私钥路径')
    if (password.length < 16 || Buffer.byteLength(password) > 200) throw new Error('共享密码至少 16 个字符，最多 200 字节')
    const cert = readFileSync(certPath)
    const key = readFileSync(keyPath)
    const leaf = new X509Certificate(cert)
    if (!leaf.checkIP(host)) throw new Error('HTTPS 证书的 IP 地址与所选局域网地址不匹配')
    if (Date.now() < Date.parse(leaf.validFrom) || Date.now() > Date.parse(leaf.validTo)) throw new Error('HTTPS 证书不在有效期内')
    const expected = createHash('sha256').update(lanDavUser + ':' + password).digest()
    const authority = port === 443 ? host : host + ':' + port
    const server = createServer({ cert, key, minVersion: 'TLSv1.2', requestTimeout: 0 }, (req, res) => {
      const origin = req.headers.origin
      const site = req.headers['sec-fetch-site']
      if ((req.headers.host !== authority && req.headers.host !== host + ':' + port) || (origin && origin !== 'https://' + authority) ||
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
    })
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
    this.active = { server, sockets, url: 'https://' + authority + '/' }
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
