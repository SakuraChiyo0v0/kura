import { useCallback, useEffect, useRef, useState } from 'react'
import { CheckCircle2, CircleAlert, Database, Download, ExternalLink, FolderOpen, FolderTree, HardDrive, HardDriveDownload, ListChecks, Lock, Network, Power, RefreshCw, Stethoscope, Tag } from 'lucide-react'
import { SettingsCard, SettingsExpander, SettingsGroup, SettingsRow } from './settings-ui.js'
import { Button, ConfirmDialog, EmptyState, FluidSegmented, ProgressBar, SelectField, StatusBadge, SwitchField, TextField, useToast } from '@sakura-ui/react'
import { folderLeaf, folderTarget } from '../shared/mount.js'
import type { CacheDoctorSettingsView, CacheDoctorStateView, ModulesStatusView, MountSettingsView } from '../shared/ipc.js'

const icon = { size: 16, strokeWidth: 1.7, 'aria-hidden': true } as const

const drives = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((d) => ({ value: `${d}:`, label: `${d}:` }))

const mountModes: { value: MountSettingsView['mode']; label: string; icon: React.ReactNode; description: string }[] = [
  { value: 'disk', label: '模拟成硬盘', icon: <HardDrive {...icon} />, description: '出现在「此电脑」里，和 C:、D: 并列。程序看不出它是远程盘，兼容性最好。' },
  { value: 'network', label: '网络位置', icon: <Network {...icon} />, description: '出现在「网络位置」里，系统当成一个网络共享。更像远程盘的本来面目，但每次卸载会在资源管理器留下一条历史。' },
  { value: 'folder', label: '挂到文件夹', icon: <FolderTree {...icon} />, description: '不占盘符，只挂成某个目录（如 D:\\KuraNAS）。盘符紧张、或只想让特定程序按路径访问时用。' },
]

/**
 * 把「小时数」说成人话。
 *
 * 光写「小时」没人能立刻反应出 720 是多久 —— 用户得自己算，
 * 而算错就会以为「设了一个月」实际设成一天。
 */
function describeCacheAge(hours: number): string {
  if (hours <= 0) return '永不淘汰'
  if (hours < 24) return `${hours} 小时`
  const days = hours / 24
  if (days < 30) return `${Math.round(days * 10) / 10} 天`
  const months = days / 30
  if (months < 12) return `${Math.round(months * 10) / 10} 个月`
  return `${Math.round((months / 12) * 10) / 10} 年`
}

const cacheModes = [
  { value: 'writes', label: '写入缓存（推荐）', description: 'Office、图片编辑器这类「写临时文件再改名」的程序能正常保存' },
  { value: 'minimal', label: '最少', description: '只缓存正在打开写入的文件' },
  { value: 'full', label: '完整', description: '读也缓存到本机，反复打开同一文件最快。缓存最多占 20 GB，超了自动淘汰最久没用的' },
  { value: 'off', label: '关闭', description: '不占本机磁盘，但很多程序无法直接保存到盘里' },
] as const

function Requirement({ ok, title, detail, action }: { ok: boolean; title: string; detail: string; action?: React.ReactNode }) {
  return (
    <li className="kura-req" data-ok={ok}>
      {ok ? <CheckCircle2 {...icon} /> : <CircleAlert {...icon} />}
      <div>
        <strong>{title}</strong>
        <p>{detail}</p>
      </div>
      {action}
    </li>
  )
}

export function ModulesView() {
  const toast = useToast()
  const [status, setStatus] = useState<ModulesStatusView | null>(null)
  const [settings, setSettings] = useState<MountSettingsView | null>(null)
  const [busy, setBusy] = useState('')
  /** 保留时长的输入框草稿：输入过程中不收口，失焦才归一 */
  const [ageText, setAgeText] = useState('0')
  /** 容量上限的草稿，同上 */
  const [gbText, setGbText] = useState('20')

  // 只认最后一次发出的请求：轮询与按钮触发的刷新会并发，保存也会被连点。
  // 先发后到的旧响应要是也 set，界面就会跳回旧值（例如连点两次开关，最后停在第一次的结果）。
  const statusSeq = useRef(0)
  const saveSeq = useRef(0)
  /** 第一次拿到状态之前失败过：整页给提示，而不是留一片空白 */
  const [loadError, setLoadError] = useState('')

  const refresh = useCallback(async () => {
    if (!window.kura) return
    const seq = ++statusSeq.current
    try {
      const next = await window.kura.modules.status()
      if (seq === statusSeq.current) setStatus(next)
    } catch (caught) {
      // 轮询挂在定时器上，抛出去就是未处理拒绝；没内容可显示时才把原因摆到页面上
      if (seq === statusSeq.current) setLoadError((prev) => prev || (caught as Error).message)
    }
  }, [])

  useEffect(() => {
    void refresh()
    void window.kura?.modules
      .mountSettings()
      .then(setSettings)
      .catch((caught: Error) => setLoadError((prev) => prev || caught.message))
  }, [refresh])

  // 两样都拿到了才算真的好了：只清 status 那次失败的话，mountSettings 的错会被下一轮轮询抹掉、页面又变空白
  useEffect(() => {
    if (status && settings) setLoadError('')
  }, [status, settings])

  // 安装、挂载过程中刷得勤一点
  const active = status?.rclone.state === 'installing' || status?.mount.state === 'starting'
  useEffect(() => {
    const timer = setInterval(() => void refresh(), active ? 600 : 3_000)
    return () => clearInterval(timer)
  }, [active, refresh])

  /**
   * 挂载是异步的：点了按钮那一刻没有结果，失败发生在几秒之后。
   * 卡片底部那行字太长被折叠、也不一定在视口里，所以状态出问题时补一条右下角提示。
   *
   * 除了「挂载失败」，还有一种要说的：卸载成功但网络位置残留没清掉（state 是 stopped 却带 error 文案）。
   * 那是卸载之后才发现的，同样得让用户看到，否则他只会看到一个点不开的死图标。
   */
  const mountError = status?.mount.error ?? ''
  const notifiedMountError = useRef('')
  useEffect(() => {
    if (!mountError || notifiedMountError.current === mountError) return
    notifiedMountError.current = mountError
    toast.notify({ title: status?.mount.state === 'error' ? '挂载失败' : '卸载完成，但有残留', description: mountError, tone: status?.mount.state === 'error' ? 'error' : 'warning' })
  }, [mountError, status?.mount.state, toast])

  const run = async (label: string, action: () => Promise<unknown>) => {
    setBusy(label)
    try {
      await action()
    } catch (caught) {
      toast.notify({ title: `${label}失败`, description: (caught as Error).message, tone: 'error', duration: 0 })
    } finally {
      setBusy('')
      void refresh()
    }
  }

  // 输入框草稿跟着保存后的值走（主进程会把超范围的钳回来，得让用户看见实际生效的值）。
  // **必须在早退之前** —— 放在 `if (!status || !settings) return` 后面会违反 Hooks 规则，
  // 首帧 status 还是 null 时就少调了两个 hook，React 直接崩（踩过：整个挂载页白屏）。
  useEffect(() => {
    if (settings) setAgeText(String(settings.cacheMaxAgeHours))
  }, [settings?.cacheMaxAgeHours])
  useEffect(() => {
    if (settings) setGbText(String(settings.cacheMaxGb))
  }, [settings?.cacheMaxGb])

  if (!status || !settings) {
    if (loadError) {
      return (
        <div className="kura-placeholder">
          <EmptyState
            title="读不到模块状态"
            description={`${loadError}（模块状态由主进程提供；重开 Kura 还这样就是程序自身的问题）`}
            action={
              <Button variant="secondary" icon={<RefreshCw {...icon} />} onClick={() => void refresh().catch((caught: Error) => setLoadError(caught.message))}>
                重试
              </Button>
            }
          />
        </div>
      )
    }
    return null
  }
  const rclone = status.rclone
  const mount = status.mount
  // 「文件夹」模式还没选父目录时不算就绪：挂载按钮灰着，并在字段下说清缺什么
  const folderMissing = settings.mode === 'folder' && !settings.folder.trim()
  const ready = rclone.state === 'ready' && status.winfsp.installed && status.davRunning && !folderMissing
  const mounted = mount.state === 'mounted' || mount.state === 'starting'
  const saveSettings = (next: MountSettingsView) => {
    setSettings(next)
    const seq = ++saveSeq.current
    void window.kura!.modules
      .saveMount(next)
      .then((saved) => {
        if (seq === saveSeq.current) setSettings(saved)
      })
      .catch((caught: Error) => {
        toast.notify({ title: '保存失败', description: caught.message, tone: 'error' })
        // 失败了界面别停在没存上的值：回读主进程那份（同样只认最新一次）
        if (seq === saveSeq.current) void window.kura!.modules.mountSettings().then((current) => seq === saveSeq.current && setSettings(current))
      })
  }

  const mountTone = mount.state === 'mounted' ? 'success' : mount.state === 'starting' ? 'accent' : mount.state === 'error' ? 'danger' : 'neutral'
  const mountLabel = { mounted: `已挂载到 ${mount.target}`, starting: '挂载中…', error: '挂载失败', stopped: '未挂载' }[mount.state]
  // 这次挂载会落在哪儿：folder 模式用「父目录\KuraNAS」，其它模式用盘符。挂载前的按钮与提示都读它
  const mountPoint = settings.folder.trim() ? folderTarget(settings.folder) : ''
  const plannedTarget = settings.mode === 'folder' ? mountPoint : settings.drive
  const pickFolder = async () => {
    const picked = await window.kura!.modules.pickFolder()
    if (picked) saveSettings({ ...settings, folder: picked })
  }

  const mountIcon = { ...icon, size: 20 }

  return (
    <div className="kura-modules kura-settings-page">
      <div className="kura-settings-page__part" data-testid="module-rclone">
      <SettingsGroup
        title="挂载到本机"
        actions={
          <StatusBadge tone={mountTone} dot size="sm">
            {mountLabel}
          </StatusBadge>
        }
      >
        {/* 主操作放第一张卡：挂上 / 卸下是这一页最常做的事 */}
        <SettingsCard
          icon={<HardDrive {...mountIcon} />}
          title={mounted ? `已挂载到 ${mount.target}` : '把 NAS 挂成本机的盘或文件夹'}
          description="用 rclone 经「本机 WebDAV」挂载，任何程序都能按路径读写；暴露范围、只读设置一并生效"
        >
          <div className="kura-form__actions">
            {mounted ? (
              <>
                <Button variant="secondary" icon={<FolderOpen {...icon} />} disabled={mount.state !== 'mounted'} onClick={() => void run('打开', () => window.kura!.modules.openDrive())}>
                  打开
                </Button>
                <Button variant="secondary" disabled={Boolean(busy)} onClick={() => void run('卸载磁盘', () => window.kura!.modules.unmount())}>
                  {busy === '卸载磁盘' ? '卸载中…' : '卸载磁盘'}
                </Button>
              </>
            ) : (
              <Button icon={<HardDriveDownload {...icon} />} disabled={!ready || Boolean(busy)} onClick={() => void run('挂载', () => window.kura!.modules.mount())}>
                {busy === '挂载' ? '挂载中…' : plannedTarget ? `挂载到 ${plannedTarget}` : '挂载'}
              </Button>
            )}
          </div>
        </SettingsCard>
        {mount.error && (
          <SettingsCard icon={<CircleAlert {...mountIcon} />} title={mount.state === 'error' ? '挂载失败' : '卸载完成，但有残留'} description={<span className="kura-set-error">{mount.error}</span>} />
        )}

        {/* 依赖：全部就绪时默认收起，缺东西时展开 */}
        <SettingsExpander
          icon={<ListChecks {...mountIcon} />}
          title="运行条件"
          description={ready || folderMissing ? 'rclone、WinFsp、本机 WebDAV 都已就绪' : '还缺东西，装好才能挂载'}
          defaultOpen={!(rclone.state === 'ready' && status.winfsp.installed && status.davRunning)}
          control={
            <Button size="sm" variant="ghost" icon={<RefreshCw {...icon} />} onClick={() => void refresh()}>
              重新检测
            </Button>
          }
        >
          <ul className="kura-reqs">
            <Requirement
              ok={rclone.state === 'ready'}
              title={rclone.state === 'ready' ? `rclone ${rclone.version || ''}` : 'rclone'}
              detail={
                rclone.state === 'ready'
                  ? rclone.source === 'system'
                    ? `使用系统里已有的：${rclone.path}`
                    : `Kura 安装的副本：${rclone.path}`
                  : rclone.state === 'installing'
                    ? `正在下载 ${status.pinnedVersion}（约 25 MB），下载完会校验 SHA256`
                    : rclone.state === 'error'
                      ? rclone.error
                      : `未安装。会从官方下载固定版本 ${status.pinnedVersion}，校验后放进 Kura 的数据目录，不改系统`
              }
              action={
                rclone.state === 'ready' ? (
                  rclone.source === 'kura' && (
                    <ConfirmDialog
                      triggerLabel="卸载"
                      title="卸载 rclone？"
                      description="会先卸掉已挂载的盘，再删除 Kura 下载的 rclone。之后需要时可以再装。"
                      confirmLabel="卸载"
                      tone="danger"
                      onConfirm={() => run('卸载', () => window.kura!.modules.uninstallRclone())}
                    />
                  )
                ) : (
                  <Button size="sm" icon={<Download {...icon} />} disabled={rclone.state === 'installing' || Boolean(busy)} onClick={() => void run('安装 rclone', () => window.kura!.modules.installRclone())}>
                    {rclone.state === 'installing' ? '安装中…' : rclone.state === 'error' ? '重试安装' : '安装'}
                  </Button>
                )
              }
            />
            {rclone.state === 'installing' && (
              <li className="kura-req__progress">
                <ProgressBar label="下载 rclone" value={Math.round(rclone.progress * 100)} max={100} showValue />
              </li>
            )}
            <Requirement
              ok={status.winfsp.installed}
              title="WinFsp"
              detail={status.winfsp.installed ? `已安装：${status.winfsp.path}` : '挂载文件系统需要的驱动，要管理员权限，Kura 不替你装。装完点「重新检测」'}
              action={
                !status.winfsp.installed && (
                  <Button size="sm" variant="secondary" icon={<ExternalLink {...icon} />} onClick={() => void window.kura?.openExternal(status.winfspDownloadPage)}>
                    官网下载
                  </Button>
                )
              }
            />
            <Requirement ok={status.davRunning} title="本机 WebDAV" detail={status.davRunning ? '正在运行，挂载会经它访问 NAS' : '没有运行：到「文件 › 本机 WebDAV」打开它'} />
          </ul>
        </SettingsExpander>
      </SettingsGroup>

      <SettingsGroup title="挂载方式">
        {/* fieldset 只借它的 disabled 语义：FluidSegmented 没有 disabled 属性，靠这个把里面的
            radio 一并禁掉。挂载中改形态会让界面换成另一种字段、真实挂的盘却不动，要换先卸载。 */}
        <SettingsCard
          wide
          icon={<Network {...mountIcon} />}
          title="挂载形态"
          description={mounted ? '挂载中不能改，先卸载' : mountModes.find((m) => m.value === settings.mode)?.description}
        >
          <fieldset className="kura-module__mode" disabled={mounted}>
            <FluidSegmented label="挂载形态" options={mountModes} value={settings.mode} onValueChange={(v) => saveSettings({ ...settings, mode: v as MountSettingsView['mode'] })} />
          </fieldset>
        </SettingsCard>
        {settings.mode === 'folder' ? (
          <SettingsCard
            wide
            icon={<FolderTree {...mountIcon} />}
            title="父目录"
            description={
              <span data-testid="folder-note">
                {mountPoint ? `会挂到 ${mountPoint}（这个目录由 rclone 创建，不能已存在）` : `Kura 会在它下面建 ${folderLeaf} 子目录作为挂载点`}
              </span>
            }
          >
            <div className="kura-set-add">
              <TextField
                label="父目录"
                value={settings.folder}
                disabled={mounted}
                placeholder="D:\\"
                onChange={(e) => setSettings({ ...settings, folder: e.target.value })}
                onBlur={() => saveSettings(settings)}
              />
              <Button size="sm" variant="secondary" icon={<FolderOpen {...icon} />} disabled={mounted} onClick={() => void pickFolder()}>
                选择…
              </Button>
            </div>
            {folderMissing && (
              <p className="kura-form__hint" data-testid="folder-missing">
                <CircleAlert {...icon} />
                还没选文件夹，选好才能挂载
              </p>
            )}
          </SettingsCard>
        ) : (
          <>
            <SettingsCard icon={<HardDrive {...mountIcon} />} title="盘符">
              <SelectField label="盘符" value={settings.drive} options={drives} disabled={mounted} onValueChange={(v) => saveSettings({ ...settings, drive: v })} />
            </SettingsCard>
            <SettingsCard icon={<Tag {...mountIcon} />} title="卷名" description="资源管理器里显示的名字">
              <TextField
                label="卷名"
                value={settings.volumeName}
                disabled={mounted}
                maxLength={32}
                onChange={(e) => setSettings({ ...settings, volumeName: e.target.value })}
                onBlur={() => saveSettings(settings)}
              />
            </SettingsCard>
          </>
        )}
        <SettingsCard icon={<Lock {...mountIcon} />} title="只读挂载" description="盘上的文件只能看、不能改">
          <SwitchField label="只读挂载" checked={settings.readOnly} disabled={mounted} onCheckedChange={(v) => saveSettings({ ...settings, readOnly: v })} />
        </SettingsCard>
        <SettingsCard icon={<Power {...mountIcon} />} title="Kura 启动时自动挂载">
          <SwitchField label="Kura 启动时自动挂载" checked={settings.autoMount} onCheckedChange={(v) => saveSettings({ ...settings, autoMount: v })} />
        </SettingsCard>
      </SettingsGroup>

      </div>

      <SettingsGroup title="缓存">
        <SettingsExpander
          icon={<Database {...mountIcon} />}
          title="缓存模式"
          description={cacheModes.find((m) => m.value === settings.cacheMode)?.description}
          control={
            <SelectField
              label="缓存"
              value={settings.cacheMode}
              options={cacheModes}
              disabled={mounted}
              onValueChange={(v) => saveSettings({ ...settings, cacheMode: v as MountSettingsView['cacheMode'] })}
            />
          }
          defaultOpen
        >
          {/* 上限与保留只有开着缓存时才有意义；0 = 不限 */}
          {settings.cacheMode !== 'off' && (
            <>
              <SettingsRow title="容量上限" description={settings.cacheMaxGb > 0 ? `最多占 ${settings.cacheMaxGb} GB，超了淘汰最久没用的` : '0 = 不限'}>
                <TextField
                  label="缓存上限（GB）"
                  data-size="short"
                  value={gbText}
                  disabled={mounted}
                  inputMode="numeric"
                  suffix="GB"
                  onChange={(e) => setGbText(e.target.value)}
                  onBlur={() => {
                    const n = Number(gbText)
                    const gb = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
                    setSettings({ ...settings, cacheMaxGb: gb })
                    saveSettings({ ...settings, cacheMaxGb: gb })
                  }}
                />
              </SettingsRow>
              {/* 一句人话的换算：光写「小时」没人能立刻反应出 720 是多久 */}
              <SettingsRow title="保留时长" description={<>现在是 <strong>{describeCacheAge(settings.cacheMaxAgeHours)}</strong>。常用：168 一周 · 720 一个月 · 0 不限</>}>
                <TextField
                  label="缓存保留"
                  data-size="short"
                  value={ageText}
                  disabled={mounted}
                  inputMode="numeric"
                  suffix="小时"
                  onChange={(e) => setAgeText(e.target.value)}
                  onBlur={() => {
                    // 失焦时才归一：输入过程中不要拒绝（否则打到超限的那一位就"打不进去"）
                    const n = Number(ageText)
                    const hours = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
                    setSettings({ ...settings, cacheMaxAgeHours: hours })
                    saveSettings({ ...settings, cacheMaxAgeHours: hours })
                  }}
                />
              </SettingsRow>
            </>
          )}
        </SettingsExpander>
        <CacheDoctorCard enabled={settings.cacheMode !== 'off'} />
      </SettingsGroup>

      {mount.log.length > 0 && (
        <details className="kura-module__log">
          <summary>rclone 输出（最近 {mount.log.length} 行）</summary>
          <pre>{mount.log.join('\n')}</pre>
        </details>
      )}
    </div>
  )
}

/**
 * 缓存体检卡片。
 *
 * 为什么需要它：rclone 判断缓存有没有过期**只比文件大小**。给音乐改个标签
 * （`年轮` → `花海`，都是 6 字节 UTF-8）文件大小纹丝不动，挂载盘上就一直是旧标签，
 * 刷新重启都没用 —— 用户没法自己看出这里有问题，所以得有个地方把话说清楚。
 */
function CacheDoctorCard({ enabled }: { enabled: boolean }) {
  const toast = useToast()
  const [state, setState] = useState<CacheDoctorStateView | null>(null)
  const [settingsDraft, setSettingsDraft] = useState<CacheDoctorSettingsView | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmRepair, setConfirmRepair] = useState(false)

  useEffect(() => {
    void window.kura?.cacheDoctor
      .state()
      .then((next) => {
        setState(next)
        setSettingsDraft(next.settings)
      })
      .catch(() => {
        // 拿不到就当没扫过，不阻塞挂载页其它内容
      })
  }, [])

  // 进度用推送，不轮询 —— 扫描可能跑几分钟，轮询会一直压着界面
  useEffect(() => {
    return window.kura?.cacheDoctor.onProgress((progress) => {
      setState((prev) => (prev ? { ...prev, progress } : prev))
    })
  }, [])

  const scan = async () => {
    setBusy(true)
    try {
      setState(await window.kura!.cacheDoctor.scan())
    } catch (caught) {
      toast.notify({ title: '体检失败', description: (caught as Error).message, tone: 'error', duration: 0 })
    } finally {
      setBusy(false)
    }
  }

  const repair = async () => {
    setConfirmRepair(false)
    setBusy(true)
    try {
      const next = await window.kura!.cacheDoctor.repair()
      setState(next)
      const fixed = next.lastRepair
      toast.notify({
        title: '修好了',
        description: fixed
          ? `补标签 ${fixed.retagged} · 重下 ${fixed.redownloaded} · 删孤儿 ${fixed.removed}${fixed.failed ? ` · 失败 ${fixed.failed}` : ''}，共下载 ${formatBytes(fixed.downloaded)}`
          : '',
        tone: fixed?.failed ? 'warning' : 'success',
        duration: 6000,
      })
    } catch (caught) {
      toast.notify({ title: '修复失败', description: (caught as Error).message, tone: 'error', duration: 0 })
    } finally {
      setBusy(false)
    }
  }

  const saveSettings = (next: CacheDoctorSettingsView) => {
    setSettingsDraft(next)
    void window.kura?.cacheDoctor.save(next).then(setSettingsDraft).catch(() => setSettingsDraft(next))
  }

  const last = state?.last
  const scanned = Boolean(last?.scannedAt)
  const problems = (last?.stale.length ?? 0) + (last?.orphans.length ?? 0)
  const progress = state?.progress
  const running = state?.busy === 'scan' || state?.busy === 'repair' || busy


  const cardIcon = { ...icon, size: 20 }
  return (
    <SettingsExpander
      data-testid="cache-doctor"
      icon={<Stethoscope {...cardIcon} />}
      title="缓存体检"
      description={
        <>
          rclone 只按<strong>文件大小</strong>判断缓存是否过期，原地改标签、换封面这类不改大小的修改它发现不了。这里按内容重新核对。
        </>
      }
      control={
        <StatusBadge tone={!enabled ? 'neutral' : problems > 0 ? 'warning' : scanned ? 'success' : 'neutral'} size="sm">
          {!enabled ? '缓存已关' : problems > 0 ? `${problems} 处待处理` : scanned ? '一切正常' : '没扫过'}
        </StatusBadge>
      }
      defaultOpen={enabled}
    >
      {enabled ? (
        <>
          <SettingsRow wide>
            <div className="kura-cache-doctor__body">
              {scanned && last ? (
                <div className="kura-cache-doctor__summary" data-testid="cache-doctor-summary">
                  <div>
                    <strong>{last.total}</strong>
                    <span>个缓存条目</span>
                  </div>
                  <div>
                    <strong>{last.intact}</strong>
                    <span>内容一致</span>
                  </div>
                  <div data-warn={last.stale.length > 0 || undefined}>
                    <strong>{last.stale.length}</strong>
                    <span>已过期</span>
                  </div>
                  <div data-warn={last.orphans.length > 0 || undefined}>
                    <strong>{last.orphans.length}</strong>
                    <span>孤儿（NAS 上已没有）</span>
                  </div>
                </div>
              ) : (
                <p className="kura-form__note">还没扫过。点「开始体检」核对本机缓存和 NAS 上的内容是否一致。</p>
              )}

              {running && progress && progress.total > 0 ? (
                <ProgressBar label={progress.phase === 'repair' ? '修复中' : '扫描中'} value={progress.done} max={progress.total} showValue />
              ) : null}

              {scanned && last && problems > 0 ? (
                <p className="kura-form__note">
                  修复需要下载 {formatBytes(last.bytes.needDownload)}
                  {last.bytes.fullRedownload > last.bytes.needDownload ? `（全部重下要 ${formatBytes(last.bytes.fullRedownload)}）` : ''}
                  。只改了标签的只补文件头，音频真变了的才整份重下。
                </p>
              ) : null}

              {/* 点「修复」→ 二次确认 → 才真的动文件 */}
              {confirmRepair ? (
                <div className="kura-cache-doctor__confirm" role="alertdialog" aria-label="确认修复缓存">
                  <p>会改动本机缓存文件：只改了标签的只补文件头（几十 KB），音频真变了的整份重下，NAS 上已不存在的孤儿缓存会被删掉。</p>
                  <div className="kura-form__actions">
                    <Button variant="primary" onClick={() => void repair()}>
                      确认修复
                    </Button>
                    <Button variant="ghost" onClick={() => setConfirmRepair(false)}>
                      取消
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="kura-form__actions">
                  <Button variant="secondary" size="sm" icon={<RefreshCw {...icon} />} disabled={running} onClick={() => void scan()}>
                    {state?.busy === 'scan' || busy ? '体检中…' : '开始体检'}
                  </Button>
                  <Button size="sm" variant={problems > 0 ? 'primary' : 'secondary'} disabled={running || problems === 0} onClick={() => setConfirmRepair(true)}>
                    修复 {problems > 0 ? `${problems} 处` : ''}
                  </Button>
                </div>
              )}
            </div>
          </SettingsRow>
          <SettingsRow title="挂载成功后自动体检" description="挂上 5 分钟后才跑，免得跟你打开文件抢带宽">
            <SwitchField
              label="挂载成功后自动体检"
              checked={settingsDraft?.scanOnMount ?? false}
              onCheckedChange={(v) => settingsDraft && saveSettings({ ...settingsDraft, scanOnMount: v })}
            />
          </SettingsRow>
          <SettingsRow title="定时体检" description="0 = 关">
            <TextField
              label="定时体检（小时，0 = 关）"
              data-size="short"
              suffix="小时"
              value={String(settingsDraft?.intervalHours ?? 0)}
              inputMode="numeric"
              onChange={(e) => settingsDraft && setSettingsDraft({ ...settingsDraft, intervalHours: Number(e.target.value) || 0 })}
              onBlur={() => settingsDraft && saveSettings(settingsDraft)}
            />
          </SettingsRow>
        </>
      ) : (
        <SettingsRow>
          <p className="kura-form__note">缓存关着的时候没有可体检的内容。</p>
        </SettingsRow>
      )}
    </SettingsExpander>
  )
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}
