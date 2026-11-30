import { useCallback, useEffect, useState } from 'react'
import { Globe, Info, Layers, RefreshCw, Server } from 'lucide-react'
import { Button, EmptyState, TextField } from '@sakura-ui/react'
import { SettingsCard, SettingsExpander, SettingsGroup, SettingsRow } from './settings-ui.js'
import { useSettings } from '@sakura-ui/electron-react'
import type { DockerInfo } from '../core/docker-types.js'
import { kuraSettingsDefaults, type KuraSettings } from '../shared/settings.js'

/**
 * 「Docker → 配置」页。
 *
 * 两件事：
 * 1. **看**：NAS 上 Docker 守护进程的系统信息（版本、根目录、存储驱动、日志驱动、
 *    **镜像加速器**）。这些是排查「拉不动镜像」「磁盘满了」「日志去哪了」的第一手资料。
 * 2. **改**：镜像站点 —— 但它改的是 **Kura 查版本列表时用哪个站点**，
 *    不是 NAS 上 daemon.json 的 `registry-mirrors`。
 *
 * 为什么不去改 daemon.json：改它要重启 dockerd，等于停掉 NAS 上所有容器。
 * 一个桌面客户端的「配置页」不该有这种破坏力 —— 那该让用户在 NAS 上自己做。
 * 所以这里**只读**系统信息，同时把「两者的区别」在界面上说清楚。
 */

const icon = { size: 16, strokeWidth: 1.7, 'aria-hidden': true } as const

function formatBytes(n: number): string {
  if (!n) return '—'
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(0)} MB`
  return `${(n / 1024 ** 3).toFixed(1)} GB`
}

/** 一行只读信息：左标签、右值。 */
function InfoRow({ label, value, mono }: { label: string; value: string; mono?: boolean }): React.JSX.Element {
  return (
    <div className="kura-set-info__row">
      <dt>{label}</dt>
      <dd className={mono ? 'is-mono' : undefined}>{value || '—'}</dd>
    </div>
  )
}

export function DockerConfigTab(): React.JSX.Element {
  const [info, setInfo] = useState<DockerInfo | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const { settings, set } = useSettings<KuraSettings>(kuraSettingsDefaults)

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const next = await window.kura!.docker.info()
      setInfo(next)
      setError('')
    } catch (caught) {
      setError((caught as Error).message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  if (error) {
    return (
      <div className="kura-placeholder">
        <EmptyState
          icon={<Server size={22} aria-hidden />}
          title="读不到 Docker 的信息"
          description={`${error}（新版 kura-server 才有这个接口；旧镜像上这里读不到系统信息，但下面的镜像站点照样能填。）`}
          action={
            <Button variant="secondary" icon={<RefreshCw {...icon} />} onClick={() => void load()}>
              重新读
            </Button>
          }
        />
      </div>
    )
  }

  if (!info && loading) return <p className="kura-form__note">读取 Docker 信息…</p>

  const hasMirrors = (info?.registryMirrors.length ?? 0) > 0
  // kura-server 没配加速器时，用户填的这个站点就是唯一的来源 —— 分开说清楚
  const kuraMirror = settings.dbRegistryMirror.trim()

  const big = { size: 20, strokeWidth: 1.7, 'aria-hidden': true } as const
  return (
    <div className="kura-docker-config kura-settings-page" data-testid="docker-config">
      <SettingsGroup title="镜像站点">
        <SettingsCard
          wide
          icon={<Globe {...big} />}
          title="查版本用的镜像站点"
          description={
            <>
              只影响 Kura 查「可装的数据库版本」，不改 NAS 上 docker 拉镜像的配置。留空走 Docker Hub 官方。常见：<code>docker.1ms.run</code>
            </>
          }
        >
          <TextField
            label="镜像站点"
            value={settings.dbRegistryMirror}
            onChange={(e) => set('dbRegistryMirror', e.target.value)}
            placeholder="如 docker.1ms.run（留空走官方）"
            spellCheck={false}
          />
        </SettingsCard>
        <SettingsExpander
          icon={<Layers {...big} />}
          title="NAS 上的镜像加速器"
          description={hasMirrors ? 'daemon.json 里的 registry-mirrors，docker 拉镜像走这里' : '没配，docker 拉镜像直接走 Docker Hub 官方，国内网络下会很慢'}
          control={<span>{hasMirrors ? `${info!.registryMirrors.length} 个` : '未配置'}</span>}
          defaultOpen={hasMirrors}
        >
          {hasMirrors ? (
            <ul className="kura-set-list">
              {info!.registryMirrors.map((mirror) => (
                <li key={mirror}>
                  <code>{mirror}</code>
                </li>
              ))}
            </ul>
          ) : (
            <SettingsRow>
              <p className="kura-form__note">
                要配得在 NAS 上改 <code>/etc/docker/daemon.json</code> 再重启 docker（会停掉所有容器，所以 Kura 不代改）。
                {kuraMirror ? <> 上面填的 <code>{kuraMirror}</code> 只用于查版本，没有配到 NAS 的 docker 上。</> : null}
              </p>
            </SettingsRow>
          )}
        </SettingsExpander>
      </SettingsGroup>

      <SettingsGroup
        title="系统信息"
        actions={
          <Button size="sm" variant="ghost" icon={<RefreshCw {...icon} />} disabled={loading} onClick={() => void load()}>
            {loading ? '读取中…' : '刷新'}
          </Button>
        }
      >
        <div className="kura-set-card kura-set-card--info">
          <dl className="kura-set-info">
            <InfoRow label="版本" value={info ? `${info.version}（API ${info.apiVersion}）` : ''} mono />
            <InfoRow label="系统" value={info ? `${info.os} · ${info.architecture}` : ''} />
            <InfoRow label="内核" value={info?.kernel ?? ''} mono />
            <InfoRow label="存储驱动" value={info?.storageDriver ?? ''} mono />
            <InfoRow label="日志驱动" value={info?.loggingDriver ?? ''} mono />
            <InfoRow label="cgroup" value={info?.cgroupVersion ?? ''} mono />
            <InfoRow label="根目录" value={info?.rootDir ?? ''} mono />
            <InfoRow label="资源" value={info ? `${info.cpus} 核 · ${formatBytes(info.memoryTotal)}` : ''} />
            <InfoRow label="容器" value={info ? `${info.containers} 个（${info.containersRunning} 运行 · ${info.containersStopped} 停止）` : ''} />
            <InfoRow label="镜像" value={info ? `${info.images} 个` : ''} />
          </dl>
        </div>
        <SettingsCard
          icon={<Info {...big} />}
          title="为什么没有「改 Docker 配置」的按钮"
          description="daemon.json 里的项改完都要重启 dockerd，会停掉 NAS 上所有容器，应该由你按自己的时间在 NAS 上做。要跑 docker 命令可以去「终端」页"
        />
      </SettingsGroup>
    </div>
  )
}
