import { createContext, useContext, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUp,
  CircleAlert,
  Copy,
  FolderCheck,
  FolderX,
  Lock,
  Plug,
  ScanSearch,
  Wifi,
  ChevronRight,
  Download,
  File as FileIcon,
  Folder,
  FolderPlus,
  HardDrive,
  Pencil,
  RefreshCw,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import {
  Button,
  Banner,
  ConfirmDialog,
  EmptyState,
  FocusDialog,
  MotionTabs,
  ProgressBar,
  Section,
  SelectField,
  StatusBadge,
  SwitchField,
  TextField,
  useToast,
} from '@sakura-ui/react'
import { SettingsCard, SettingsExpander, SettingsFooter, SettingsGroup, SettingsRow } from './settings-ui.js'
import { humanBytes } from '../core/stats.js'
import { directoryHistory } from './directory-history.js'
import type { ConnectionSummary, DavSettingsView, DavStatusView, FileEntry, LanDavSettingsView, LanDavStatusView, NasDirListing, NasScopeCheck, NasScopeView, Transfer } from '../shared/ipc.js'

const icon = { size: 16, strokeWidth: 1.7, 'aria-hidden': true } as const

function parentOf(path: string): string {
  const at = path.lastIndexOf('/')
  return at <= 0 ? '/' : path.slice(0, at)
}

function joinPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`
}

function formatTime(ms: number): string {
  return ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : ''
}

/** 只允许一段名字：不能带斜杠、不能是 . / ..（这些由 WebDAV 路径规范化拒绝，提前在界面挡住更友好）。 */
function validName(name: string): string | undefined {
  const n = name.trim()
  if (!n) return '名字不能为空'
  if (/[\\/]/.test(n)) return '名字里不能有 / 或 \\'
  if (n === '.' || n === '..') return '名字不能是 . 或 ..'
  return undefined
}

/** 面包屑：/volume1/照片 → [/] [volume1] [照片] */
function Breadcrumbs({ path, onNavigate }: { path: string; onNavigate: (path: string) => void }) {
  const parts = path.split('/').filter(Boolean)
  return (
    <nav className="kura-crumbs" aria-label="当前位置">
      <button type="button" className="kura-crumbs__item" onClick={() => onNavigate('/')}>
        <HardDrive {...icon} /> NAS
      </button>
      {parts.map((part, i) => {
        const target = '/' + parts.slice(0, i + 1).join('/')
        return (
          <span key={target} className="kura-crumbs__seg">
            <ChevronRight size={14} aria-hidden />
            <button type="button" className="kura-crumbs__item" aria-current={i === parts.length - 1 ? 'page' : undefined} onClick={() => onNavigate(target)}>
              {part}
            </button>
          </span>
        )
      })}
    </nav>
  )
}

/** 就地输入一个名字（新建文件夹 / 改名）。 */
function NameForm({ initial, submitLabel, onSubmit, onCancel }: { initial: string; submitLabel: string; onSubmit: (name: string) => Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState(initial)
  const [busy, setBusy] = useState(false)
  const error = name === initial && initial ? undefined : validName(name)
  return (
    <form
      className="kura-files__name-form"
      onSubmit={(event) => {
        event.preventDefault()
        if (error || busy) return
        setBusy(true)
        void onSubmit(name.trim()).finally(() => setBusy(false))
      }}
    >
      <TextField label="名称" value={name} onChange={(e) => setName(e.target.value)} autoFocus error={name ? error : undefined} />
      <Button type="submit" size="sm" disabled={Boolean(error) || busy}>
        {busy ? '处理中…' : submitLabel}
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
        取消
      </Button>
    </form>
  )
}

function TransferList({ transfers, onCancel }: { transfers: Transfer[]; onCancel: (id: string) => void }) {
  if (transfers.length === 0) return null
  return (
    <Section className="kura-transfers" aria-label="传输" title="传输">
      <ul>
        {transfers.slice(0, 8).map((t) => {
          const tone = t.state === 'error' ? 'danger' : t.state === 'done' ? 'success' : t.state === 'cancelled' ? 'warning' : 'accent'
          const label = { running: t.kind === 'upload' ? '上传中' : '下载中', done: '完成', error: '失败', cancelled: '已取消' }[t.state]
          return (
            <li key={t.id} data-testid="transfer" data-state={t.state}>
              <ProgressBar
                label={`${t.kind === 'upload' ? '↑' : '↓'} ${t.name}`}
                value={t.total ? t.done : t.state === 'done' ? 1 : undefined}
                max={t.total || 1}
                tone={tone}
                description={t.state === 'error' ? t.error : `${label} · ${humanBytes(t.done)}${t.total ? ` / ${humanBytes(t.total)}` : ''}`}
              />
              {t.state === 'running' && (
                <Button size="sm" variant="ghost" icon={<X {...icon} />} aria-label={`取消 ${t.name}`} onClick={() => onCancel(t.id)} />
              )}
            </li>
          )
        })}
      </ul>
    </Section>
  )
}

const HistoryContext = createContext<ReturnType<typeof directoryHistory> | null>(null)

function Browser() {
  const history = useContext(HistoryContext)!
  const [favorites, setFavorites] = useState(history.favorites)
  const toast = useToast()
  function toggleFavorite(dir: string) {
    const next = favorites.includes(dir) ? favorites.filter(p => p !== dir) : [...favorites, dir]
    if (history.saveFavorites(next)) setFavorites(next)
    else toast.notify({ title: '无法保存收藏，请检查本地存储', tone: 'error' })
  }
  const [path, setPath] = useState('/')
  const [entries, setEntries] = useState<FileEntry[] | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [mode, setMode] = useState<'idle' | 'mkdir' | { rename: FileEntry }>('idle')
  const [query, setQuery] = useState('')
  const [transfers, setTransfers] = useState<Transfer[]>([])

  // 只认最后一次 load：连点两个文件夹时，先发的那次晚回来不能把界面拉回去
  const pathRef = useRef('/')
  const loadSeq = useRef(0)
  const load = useCallback(async (target: string, restore = false) => {
    if (!window.kura) return
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      let listing
      try {
        listing = await window.kura.files.list(target)
      } catch (err) {
        if (!restore || target === '/' || seq !== loadSeq.current) throw err
        listing = await window.kura.files.list('/')
      }
      if (seq !== loadSeq.current) return
      history.visit(listing.path)
      setPath(listing.path)
      if (target !== pathRef.current) {
        setQuery('')
        setMode('idle')
      }
      pathRef.current = listing.path
      setEntries(listing.entries)
      setError('')
      setSelected([])
    } catch (caught) {
      if (seq === loadSeq.current) setError((caught as Error).message)
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [history])

  useEffect(() => {
    void load(history.last(), true)
    return () => { loadSeq.current++ }
  }, [history, load])

  // 上一轮看到的传输里有没有在跑的：放 ref 里比较，不在 setState 的 updater 里做副作用
  // （updater 必须是纯函数，StrictMode 下会被调两次，副作用就跟着跑两次）
  const wasRunning = useRef(false)
  const transferSeq = useRef(0)

  // 传输进度：有在跑的就每 700ms 刷一次；全部结束后刷新当前目录（上传的文件该出现了）
  const running = transfers.some((t) => t.state === 'running')
  useEffect(() => {
    if (!window.kura) return
    let stopped = false
    const tick = async () => {
      const seq = ++transferSeq.current
      const next = await window.kura!.files.transfers()
      if (stopped || seq !== transferSeq.current) return
      const nowRunning = next.some((t) => t.state === 'running')
      if (wasRunning.current && !nowRunning && next.some((t) => t.kind === 'upload')) void load(path)
      wasRunning.current = nowRunning
      setTransfers(next)
    }
    void tick()
    const timer = setInterval(() => void tick(), running ? 700 : 3_000)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [running, path, load])

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (entries ?? []).filter((e) => !q || e.name.toLowerCase().includes(q))
  }, [entries, query])

  const act = async (title: string, action: () => Promise<unknown>, reload = true) => {
    try {
      await action()
      if (reload) await load(path)
    } catch (caught) {
      toast.notify({ title, description: (caught as Error).message, tone: 'error', duration: 0 })
    }
  }

  const refreshTransfers = () => {
    const seq = ++transferSeq.current
    void window.kura?.files.transfers().then((next) => {
      if (seq !== transferSeq.current) return
      // 这里拿到「在跑」也要记下，否则刚开始的上传结束时 tick 看不到「跑 → 停」，不会刷新目录
      if (next.some((t) => t.state === 'running')) wasRunning.current = true
      setTransfers(next)
    })
  }

  const toggle = (p: string) => setSelected((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]))
  const allChecked = visible.length > 0 && visible.every((e) => selected.includes(e.path))

  return (
    <div className="kura-files">
      <div className="kura-toolbar">
        <Button variant="ghost" icon={<ArrowUp {...icon} />} aria-label="上一级" disabled={path === '/'} onClick={() => void load(parentOf(path))} />
        <Breadcrumbs path={path} onNavigate={(p) => void load(p)} />
        {path !== '/' && (
          <Button variant="ghost" disabled={loading || !!error} aria-pressed={favorites.includes(path)}
            aria-label={favorites.includes(path) ? '取消收藏当前目录' : '收藏当前目录'}
            title={favorites.includes(path) ? '取消收藏当前目录' : '收藏当前目录'}
            icon={<Star {...icon} fill={favorites.includes(path) ? 'currentColor' : 'none'} />}
            onClick={() => toggleFavorite(path)} />
        )}
        <div className="kura-toolbar__search">
          <TextField label="筛选当前目录" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="文件名" />
        </div>
        <Button variant="ghost" icon={<RefreshCw {...icon} />} aria-label="刷新" disabled={loading} onClick={() => void load(path)} />
        <Button variant="secondary" icon={<FolderPlus {...icon} />} onClick={() => setMode('mkdir')}>
          新建文件夹
        </Button>
        <Button
          icon={<Upload {...icon} />}
          onClick={() =>
            void act(
              '上传失败',
              async () => {
                const n = await window.kura!.files.upload(path)
                if (n) toast.notify({ title: `开始上传 ${n} 个文件`, tone: 'success' })
                refreshTransfers()
              },
              false,
            )
          }
        >
          上传
        </Button>
      </div>

      {favorites.length > 0 && (
        <nav className="kura-favorites" aria-label="收藏目录">
          <span className="kura-form__note">收藏</span>
          {favorites.map(dir => (
            <span key={dir} className="kura-favorites__item">
              <button type="button" className="kura-crumbs__item" title={dir} aria-label={`打开 ${dir}`}
                aria-current={path === dir ? 'page' : undefined} onClick={() => void load(dir)}>
                {dir.split('/').at(-1)}
              </button>
              <button type="button" className="kura-crumbs__item" aria-label={`取消收藏 ${dir}`}
                title={`取消收藏 ${dir}`} onClick={() => toggleFavorite(dir)}><X {...icon} /></button>
            </span>
          ))}
        </nav>
      )}

      {mode === 'mkdir' && (
        <NameForm
          initial=""
          submitLabel="新建"
          onCancel={() => setMode('idle')}
          onSubmit={(name) => act('新建文件夹失败', () => window.kura!.files.mkdir(joinPath(path, name))).then(() => setMode('idle'))}
        />
      )}
      {typeof mode === 'object' && (
        <NameForm
          initial={mode.rename.name}
          submitLabel="改名"
          onCancel={() => setMode('idle')}
          onSubmit={(name) =>
            act('改名失败', () => window.kura!.files.rename(mode.rename.path, joinPath(parentOf(mode.rename.path), name))).then(() => setMode('idle'))
          }
        />
      )}

      {selected.length > 0 && (
        <div className="kura-files__selection" role="region" aria-label="已选择的项目">
          <span>已选 {selected.length} 项</span>
          <Button
            size="sm"
            variant="secondary"
            icon={<Download {...icon} />}
            onClick={() =>
              void act(
                '下载失败',
                async () => {
                  const n = await window.kura!.files.download(selected)
                  if (n) toast.notify({ title: `开始下载 ${n} 个文件`, tone: 'success' })
                  refreshTransfers()
                },
                false,
              )
            }
          >
            下载
          </Button>
          {selected.length === 1 && (
            <Button
              size="sm"
              variant="secondary"
              icon={<Pencil {...icon} />}
              onClick={() => {
                const entry = entries?.find((e) => e.path === selected[0])
                if (entry) setMode({ rename: entry })
              }}
            >
              改名
            </Button>
          )}
          <ConfirmDialog
            triggerLabel="删除"
            title={`删除 ${selected.length} 项？`}
            description={`将从 NAS 上永久删除：${selected.map((p) => p.slice(p.lastIndexOf('/') + 1)).join('、')}。文件夹会连同里面的内容一起删除，无法撤销。`}
            confirmLabel="删除"
            tone="danger"
            onConfirm={() => act('删除失败', () => window.kura!.files.remove(selected))}
          />
          <Button size="sm" variant="ghost" onClick={() => setSelected([])}>
            取消选择
          </Button>
        </div>
      )}

      {error ? (
        <div className="kura-placeholder">
          <EmptyState
            title="打不开这个目录"
            description={error}
            action={
              <Button variant="secondary" onClick={() => entries ? void load(path) : void load(history.last(), true)}>
                重试
              </Button>
            }
          />
        </div>
      ) : entries === null ? (
        <div className="kura-placeholder">
          <EmptyState title="正在读取" description="经映射层连接 NAS 的 WebDAV" />
        </div>
      ) : visible.length === 0 ? (
        <div className="kura-placeholder">
          <EmptyState title={query ? '没有匹配的文件' : '空文件夹'} description={query ? '换个关键字' : '可以上传文件，或新建文件夹'} />
        </div>
      ) : (
        <table className="kura-files__table" data-testid="file-table">
          <thead>
            <tr>
              <th className="kura-files__check">
                <input
                  type="checkbox"
                  aria-label="全选"
                  checked={allChecked}
                  onChange={() => setSelected(allChecked ? [] : visible.map((e) => e.path))}
                />
              </th>
              <th>名称</th>
              <th className="kura-files__num">大小</th>
              <th>修改时间</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((entry) => (
              <tr key={entry.path} data-selected={selected.includes(entry.path) || undefined} data-name={entry.name}>
                <td className="kura-files__check">
                  <input type="checkbox" aria-label={`选择 ${entry.name}`} checked={selected.includes(entry.path)} onChange={() => toggle(entry.path)} />
                </td>
                <td>
                  <button
                    type="button"
                    className="kura-files__name"
                    title={entry.isDir ? '打开文件夹' : '用默认程序打开（会先下载到临时目录）'}
                    onClick={() =>
                      entry.isDir
                        ? void load(entry.path)
                        : void act('打开失败', () => window.kura!.files.open(entry.path), false).then(refreshTransfers)
                    }
                  >
                    {entry.isDir ? <Folder {...icon} className="kura-files__dir-icon" /> : <FileIcon {...icon} />}
                    <span>{entry.name}</span>
                  </button>
                </td>
                <td className="kura-files__num">{entry.isDir ? '' : humanBytes(entry.size)}</td>
                <td className="kura-files__time">{formatTime(entry.modified)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <TransferList transfers={transfers} onCancel={(id) => void window.kura?.files.cancel(id).then(refreshTransfers)} />
    </div>
  )
}

/**
 * 目录选择器：从 NAS 的目录树里点着挑，不用手输路径。
 *
 * 为什么要单独一个接口（而不是复用文件页的浏览）：范围是白名单，**没放行的目录在 WebDAV 视图里根本不存在**。
 * 最需要挑的恰恰是范围外的目录 —— 只能靠手输的话，拼错一个字符就静默不生效。
 * 所以这里打 kura-server 的 `/_kura/api/browse`，只列目录名、不读文件名。
 */
function DirPicker({
  open,
  onOpenChange,
  title,
  onPick,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  onPick: (path: string) => void
}) {
  const [path, setPath] = useState('/')
  const [listing, setListing] = useState<NasDirListing | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  // 只认最后一次：连点两层时先发的那次晚回来不能把界面拉回去
  const seq = useRef(0)
  const load = useCallback(async (target: string) => {
    if (!window.kura) return
    const mine = ++seq.current
    setLoading(true)
    try {
      const next = await window.kura.nasScope.browse(target)
      if (mine !== seq.current) return
      setListing(next)
      setPath(next.path)
      setError('')
    } catch (caught) {
      if (mine === seq.current) setError((caught as Error).message)
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [])

  const history = useContext(HistoryContext)!
  const [recent, setRecent] = useState<string[]>([])
  function pick(target: string) {
    onPick(target)
    history.pick(target)
    onOpenChange(false)
  }

  useEffect(() => {
    if (!open) return
    setRecent(history.recent())
    setPath('/')
    setListing(null)
    setError('')
    void load('/')
    return () => { seq.current++ }
  }, [open, load, history])

  const parts = path.split('/').filter(Boolean)

  return (
    <FocusDialog
      triggerLabel={title}
      title={title}
      description="点击目录名进入，点击「选这个」直接选择。"
      open={open}
      onOpenChange={onOpenChange}
      triggerClassName="kura-hidden-trigger"
    >
      <div className="kura-picker" data-testid="dir-picker">
        {recent.length > 0 && (
          <div className="kura-picker__recent" role="group" aria-label="最近选择">
            <span className="kura-form__note">最近选择</span>
            {recent.map(dir => (
              <button key={dir} type="button" className="kura-crumbs__item" title={dir}
                onClick={() => void load(dir)}>{dir}</button>
            ))}
          </div>
        )}
        <div className="kura-picker__bar">
          <Button variant="ghost" size="sm" icon={<ArrowUp {...icon} />} aria-label="上一级" disabled={path === '/'} onClick={() => void load(parentOf(path))} />
          <nav className="kura-crumbs" aria-label="当前目录">
            <button type="button" className="kura-crumbs__item" onClick={() => void load('/')}>
              <HardDrive {...icon} /> NAS
            </button>
            {parts.map((part, i) => {
              const target = '/' + parts.slice(0, i + 1).join('/')
              return (
                <span key={target} className="kura-crumbs__seg">
                  <ChevronRight size={14} aria-hidden />
                  <button
                    type="button"
                    className="kura-crumbs__item"
                    aria-current={i === parts.length - 1 ? 'page' : undefined}
                    onClick={() => void load(target)}
                  >
                    {part}
                  </button>
                </span>
              )
            })}
          </nav>
        </div>

        {error ? (
          <Banner tone="warning" description={error} />
        ) : listing === null ? (
          <p className="kura-form__note">正在读取目录…</p>
        ) : listing.entries.length === 0 ? (
          <p className="kura-form__note" data-testid="picker-empty">
            这个目录下面没有子目录
          </p>
        ) : (
          <ul className="kura-picker__list" data-testid="picker-list">
            {listing.entries.map((entry) => (
              <li key={entry.path}>
                <button type="button" className="kura-picker__row" onClick={() => void load(entry.path)} title={`进入 ${entry.path}`}>
                  <Folder {...icon} className="kura-files__dir-icon" />
                  <span>{entry.name}</span>
                </button>
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid="picker-pick"
                  aria-label={`选择 ${entry.path}`}
                  disabled={loading}
                  onClick={() => pick(entry.path)}
                >
                  选这个
                </Button>
              </li>
            ))}
          </ul>
        )}

        {listing?.truncated && <p className="kura-form__note">子目录太多，只列了前 {listing.entries.length} 个；可以输路径精确指定。</p>}

        <div className="kura-form__actions">
          <Button
            data-testid="picker-current"
            disabled={!listing || loading || Boolean(error)}
            onClick={() => pick(path)}
          >
            {loading ? '读取中…' : `选择 ${path}`}
          </Button>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            取消
          </Button>
        </div>
      </div>
    </FocusDialog>
  )
}

/** 一组路径规则的编辑器：每行一条，增删即时反映在草稿里。 */
/** 一组路径规则：放进可展开卡片，一行一条，底部一行「输入路径 + 添加 + 浏览」。 */
function RuleList({
  label,
  description,
  icon: headerIcon,
  rules,
  onChange,
  testId,
}: {
  label: string
  description: string
  icon: React.ReactNode
  rules: string[]
  onChange: (rules: string[]) => void
  testId: string
}) {
  const [draft, setDraft] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const add = (raw: string) => {
    const v = raw.trim()
    if (!v) return
    const normalized = '/' + v.replace(/\\/g, '/').split('/').filter(Boolean).join('/')
    if (!rules.includes(normalized)) onChange([...rules, normalized])
    setDraft('')
  }
  return (
    <SettingsExpander
      icon={headerIcon}
      title={label}
      description={description}
      control={<span>{rules.length} 项</span>}
      defaultOpen
      data-testid={testId}
    >
      <ul className="kura-set-list">
        {rules.map((rule) => (
          <li key={rule}>
            <code>{rule}</code>
            <Button size="sm" variant="ghost" icon={<Trash2 {...icon} />} aria-label={`移除 ${rule}`} onClick={() => onChange(rules.filter((r) => r !== rule))} />
          </li>
        ))}
        {rules.length === 0 && <li className="kura-set-list__empty">还没有</li>}
      </ul>
      <SettingsRow wide>
        <form
          className="kura-set-add kura-rules__add"
          onSubmit={(event) => {
            event.preventDefault()
            add(draft)
          }}
        >
          <TextField label={`添加${label}`} placeholder="输入路径，如 /volume1/照片" value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} />
          <Button type="submit" size="sm" variant="secondary" disabled={!draft.trim()}>
            添加
          </Button>
          {/* 手输保留：排除规则支持 * 通配（如 /volume1/@*），那种规则在目录树里点不出来 */}
          <Button size="sm" variant="ghost" icon={<Folder {...icon} />} data-testid="picker-open" onClick={() => setPickerOpen(true)}>
            浏览…
          </Button>
        </form>
      </SettingsRow>
      <DirPicker open={pickerOpen} onOpenChange={setPickerOpen} title={`选择${label}`} onPick={add} />
    </SettingsExpander>
  )
}

function CopyUrl({ url, testId }: { url: string; testId: string }) {
  const toast = useToast()
  return (
    <span className="kura-set-url">
      <code data-testid={testId}>{url}</code>
      <Button
        size="sm"
        variant="ghost"
        icon={<Copy {...icon} />}
        aria-label="复制地址"
        onClick={() =>
          void window.kura
            ?.copyText(url)
            .then(() => toast.notify({ title: '已复制', description: url, tone: 'success' }))
            .catch((caught: Error) => toast.notify({ title: '复制失败', description: caught.message, tone: 'error' }))
        }
      />
    </span>
  )
}

const portInput = (value: string) => Number(value.replace(/\D/g, '').slice(0, 5)) || 0

function LocalDavPanel() {
  const toast = useToast()
  const [status, setStatus] = useState<DavStatusView | null>(null)
  const [draft, setDraft] = useState<DavSettingsView | null>(null)
  const [saving, setSaving] = useState(false)

  const davSeq = useRef(0)
  const refresh = useCallback(async () => {
    if (!window.kura) return
    const seq = ++davSeq.current
    const next = await window.kura.dav.get()
    if (seq !== davSeq.current) return
    setStatus(next)
    setDraft((prev) => prev ?? next.settings)
  }, [])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 3_000)
    return () => clearInterval(timer)
  }, [refresh])

  if (!status || !draft) return null

  const tone = !status.settings.enabled ? 'neutral' : !status.running ? 'danger' : status.upstreamError ? 'warning' : 'success'
  const label = !status.settings.enabled ? '已关闭' : !status.running ? '监听失败' : status.upstreamError ? 'NAS 侧不可用' : '运行中'

  const save = (next: DavSettingsView) => {
    setDraft(next)
    setSaving(true)
    // 保存期间回来的轮询结果是旧状态：作废它们
    davSeq.current++
    void window
      .kura!.dav.save(next)
      .then((saved) => {
        davSeq.current++
        setStatus(saved)
        setDraft(saved.settings)
      })
      .catch((caught: Error) => {
        toast.notify({ title: '保存失败', description: caught.message, tone: 'error', duration: 0 })
        setDraft(status.settings)
      })
      .finally(() => setSaving(false))
  }
  const portDirty = draft.port !== status.settings.port

  return (
    <div className="kura-dav kura-settings-page">
      <SettingsGroup
        title="本机 WebDAV"
        actions={
          <StatusBadge tone={tone} dot size="sm">
            {label}
          </StatusBadge>
        }
      >
        {!status.available && <Banner tone="warning" description="服务端清单里还没有 webdav 服务：NAS 侧的 nas-webdav 没部署、或清单还没同步到。" />}
        <SettingsCard
          icon={<HardDrive {...icon} size={20} />}
          title="启用"
          description={
            status.running ? (
              <CopyUrl url={status.url} testId="dav-url" />
            ) : (
              '给本机其他程序用（映射网络驱动器、播放器、同步工具），无需账号密码，只能从本机访问'
            )
          }
        >
          <SwitchField label="启用本机 WebDAV" checked={draft.enabled} disabled={saving} onCheckedChange={(enabled) => save({ ...draft, enabled })} />
        </SettingsCard>
        <SettingsCard icon={<Plug {...icon} size={20} />} title="本机端口" description="只监听 127.0.0.1；改完点保存才会换端口">
          <TextField label="本机端口" inputMode="numeric" data-size="short" value={String(draft.port)} onChange={(e) => setDraft({ ...draft, port: portInput(e.target.value) })} />
          {portDirty && (
            <>
              <Button size="sm" variant="ghost" onClick={() => setDraft({ ...draft, port: status.settings.port })}>
                撤销
              </Button>
              <Button size="sm" disabled={saving || draft.port <= 0} onClick={() => save(draft)}>
                {saving ? '保存中…' : '保存'}
              </Button>
            </>
          )}
        </SettingsCard>
        {(status.lastError || status.upstreamError) && (
          <SettingsCard icon={<CircleAlert {...icon} size={20} />} title="出错了" description={<span className="kura-set-error">{status.lastError || status.upstreamError}</span>} />
        )}
        <p className="kura-set-meta">
          请求 {status.requests} · 失败 {status.errors} · ↑ {humanBytes(status.bytesUp)} · ↓ {humanBytes(status.bytesDown)}
        </p>
      </SettingsGroup>

      <LanDavPanel />
      <NasScopePanel />
    </div>
  )
}

function LanDavPanel() {
  const toast = useToast()
  const [status, setStatus] = useState<LanDavStatusView | null>(null)
  const [draft, setDraft] = useState<LanDavSettingsView | null>(null)
  const [password, setPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState('')

  useEffect(() => {
    void window.kura?.dav.lanGet()
      .then((next) => {
        setStatus(next)
        setDraft(next.settings)
      })
      .catch((caught: Error) => setLoadError(caught.message))
  }, [])

  if (!status || !draft) {
    return loadError ? (
      <SettingsGroup title="局域网 WebDAV">
        <Banner tone="danger" description={loadError} />
      </SettingsGroup>
    ) : null
  }
  const set = <K extends keyof LanDavSettingsView>(key: K, value: LanDavSettingsView[K]) => setDraft({ ...draft, [key]: value })
  const dirty = JSON.stringify(draft) !== JSON.stringify(status.settings) || Boolean(password)
  const addresses = [...new Set([...status.addresses, ...(draft.host ? [draft.host] : [])])]
  const usesHttps = draft.protocol === 'https'
  const passwordOk = password ? [...password].length >= 8 : status.passwordConfigured
  const ready = !draft.enabled || Boolean(draft.username.trim() && draft.host && (!usesHttps || (draft.certPath.trim() && draft.keyPath.trim())) &&
    passwordOk && draft.port > 0 && draft.port <= 65535)
  const missing = !draft.enabled
    ? ''
    : !draft.host
      ? '还没选监听地址'
      : !draft.username.trim()
        ? '还没填用户名'
        : !passwordOk
          ? (password ? '密码至少 8 个字符' : '还没设密码')
          : usesHttps && !(draft.certPath.trim() && draft.keyPath.trim())
            ? 'HTTPS 需要证书和私钥'
            : ''

  const save = () => {
    setSaving(true)
    void window.kura!.dav.lanSave(draft, draft.enabled ? password || undefined : undefined)
      .then((next) => {
        setStatus(next)
        setDraft(next.settings)
        setPassword('')
        toast.notify({ title: '已保存', tone: 'success' })
      })
      .catch((caught: Error) => toast.notify({ title: '保存失败', description: caught.message, tone: 'error', duration: 0 }))
      .finally(() => setSaving(false))
  }

  return (
    <SettingsGroup
      title="局域网 WebDAV"
      actions={
        <StatusBadge tone={status.url ? 'success' : status.settings.enabled ? 'danger' : 'neutral'} dot size="sm">
          {status.url ? '运行中' : status.settings.enabled ? '监听失败' : '已关闭'}
        </StatusBadge>
      }
    >
      {/* 开关只改草稿：打开后要先填账号密码才能真正监听，所以和下面的字段一起保存。
          错误信息和保存按钮都在面板里，所以出错时也必须能展开，否则用户够不着。 */}
      <SettingsExpander
        icon={<Wifi {...icon} size={20} />}
        title="局域网共享"
        description={status.url ? <CopyUrl url={status.url} testId="dav-lan-url" /> : '让手机等同网设备访问，沿用下方的暴露范围和只读设置'}
        control={
          <SwitchField
            label="局域网共享"
            checked={draft.enabled}
            onCheckedChange={(enabled) => setDraft({ ...draft, enabled, host: draft.host || status.addresses[0] || '' })}
          />
        }
        open={draft.enabled || dirty || Boolean(status.lastError) || undefined}
      >
        {draft.enabled && (
          <>
            <SettingsRow title="监听地址" description="这台电脑在局域网里的 IP">
              <SelectField label="监听地址" value={draft.host} options={addresses.map((address) => ({ value: address, label: address }))} onValueChange={(value) => set('host', value)} />
            </SettingsRow>
            <SettingsRow title="端口" description="Windows 防火墙须允许这个端口">
              <TextField label="局域网端口" inputMode="numeric" data-size="short" value={String(draft.port)} onChange={(e) => set('port', portInput(e.target.value))} />
            </SettingsRow>
            <SettingsRow title="协议" description={usesHttps ? '证书须包含所选 IP，且受手机信任' : 'HTTP 不加密密码和文件内容，只在信任的网络使用'}>
              <SelectField
                label="连接协议"
                value={draft.protocol}
                options={[{ value: 'https', label: 'HTTPS' }, { value: 'http', label: 'HTTP' }]}
                onValueChange={(value) => set('protocol', value === 'http' ? 'http' : 'https')}
              />
            </SettingsRow>
            {usesHttps && (
              <>
                <SettingsRow title="证书路径" description="PEM 格式">
                  <TextField label="HTTPS 证书路径（PEM）" value={draft.certPath} onChange={(e) => set('certPath', e.target.value)} spellCheck={false} />
                </SettingsRow>
                <SettingsRow title="私钥路径" description="PEM 格式">
                  <TextField label="HTTPS 私钥路径（PEM）" value={draft.keyPath} onChange={(e) => set('keyPath', e.target.value)} spellCheck={false} />
                </SettingsRow>
              </>
            )}
            <SettingsRow title="用户名">
              <TextField label="共享用户名" value={draft.username} maxLength={64} autoComplete="username" onChange={(e) => set('username', e.target.value)} />
            </SettingsRow>
            <SettingsRow title="密码" description={status.passwordConfigured ? '留空沿用原密码' : '至少 8 个字符'}>
              <TextField
                label="共享密码"
                type="password"
                autoComplete="new-password"
                value={password}
                placeholder={status.passwordConfigured ? '留空沿用原密码' : '至少 8 个字符'}
                onChange={(e) => setPassword(e.target.value)}
              />
            </SettingsRow>
          </>
        )}
        {status.lastError && (
          <SettingsRow>
            <p className="kura-set-error">{status.lastError}</p>
          </SettingsRow>
        )}
        {(dirty || status.lastError) && (
          <SettingsFooter>
            {missing && <span className="kura-set-footer__note">{missing}</span>}
            <Button
              variant="ghost"
              disabled={!dirty || saving}
              onClick={() => {
                setDraft(status.settings)
                setPassword('')
              }}
            >
              撤销
            </Button>
            <Button disabled={saving || !ready} onClick={save}>
              {saving ? '保存中…' : '保存共享设置'}
            </Button>
          </SettingsFooter>
        )}
      </SettingsExpander>
    </SettingsGroup>
  )
}

/**
 * NAS 侧那份暴露范围。放在 NAS 的 kura-server 上，客户端走网关读写 ——
 * 它是**唯一**一份范围：文件页的浏览、本机 WebDAV、Z: 盘、外部程序都由它裁。
 *
 * 保存是整体替换（服务端契约如此）：删一条再保存必须真的删掉。
 * 放行、排除、只读改完一起保存：范围是整体替换，逐条即时保存会让中间态（比如先删 / 还没加新目录）短暂生效。
 */
function NasScopePanel() {
  const toast = useToast()
  const [scope, setScope] = useState<NasScopeView | null>(null)
  const [draft, setDraft] = useState<NasScopeView | null>(null)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [probe, setProbe] = useState('/volume1')
  const [probePickerOpen, setProbePickerOpen] = useState(false)
  const [probeResult, setProbeResult] = useState<NasScopeCheck | null>(null)

  const refresh = useCallback(async () => {
    if (!window.kura) return
    try {
      const next = await window.kura.nasScope.get()
      setScope(next)
      setLoadError('')
      setDraft((prev) => prev ?? next)
    } catch (caught) {
      // 读不到就说清为什么（映射没起来 / 网关没有这个接口 —— 旧版 kura-server）
      setLoadError((caught as Error).message)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  if (loadError) {
    return (
      <SettingsGroup title="暴露范围">
        <Banner
          tone="warning"
          description={
            <>
              读不到 NAS 上的暴露范围：{loadError}
              <br />
              范围存在 NAS 的 kura-server 上。确认映射已在运行，且 NAS 上的镜像够新（旧版还没有这个接口）。
            </>
          }
        />
      </SettingsGroup>
    )
  }
  if (!scope || !draft) return null

  const dirty = JSON.stringify(draft) !== JSON.stringify(scope)
  const set = <K extends keyof NasScopeView>(key: K, value: NasScopeView[K]) => setDraft({ ...draft, [key]: value })
  const isDefault = JSON.stringify({ ...draft, ...scope.defaults }) === JSON.stringify(draft)

  return (
    <>
      <SettingsGroup
        title="暴露范围"
        actions={<span className="kura-set-group__hint">存在 NAS 上，文件页、本机 WebDAV、挂载盘共用这一份</span>}
      >
        <SettingsCard icon={<Lock {...icon} size={20} />} title="只读" description="所有走 WebDAV 的读写都变成只读">
          <SwitchField label="只读" checked={draft.readOnly} onCheckedChange={(v) => set('readOnly', v)} />
        </SettingsCard>
        <RuleList
          testId="scope-include"
          label="放行目录"
          icon={<FolderCheck {...icon} size={20} />}
          description="这些目录及其下所有内容可见；上级目录只露出通往它的路径"
          rules={draft.include}
          onChange={(v) => set('include', v)}
        />
        <RuleList
          testId="scope-exclude"
          label="排除目录"
          icon={<FolderX {...icon} size={20} />}
          description="优先于放行，按路径前缀判断，支持 * 通配"
          rules={draft.exclude}
          onChange={(v) => set('exclude', v)}
        />
        {/* 保存栏常驻在组底部：范围要整体提交，有改动时高亮 */}
        <div className="kura-set-savebar" data-dirty={dirty || undefined}>
          <span>{dirty ? '有未保存的改动，保存后对下一个请求立即生效' : '范围已是最新'}</span>
          <Button variant="ghost" size="sm" disabled={isDefault || saving} onClick={() => setDraft({ ...draft, ...scope.defaults })}>
            恢复默认
          </Button>
          <Button variant="ghost" size="sm" disabled={!dirty || saving} onClick={() => setDraft(scope)}>
            撤销
          </Button>
          <Button
            size="sm"
            data-testid="scope-save"
            disabled={!dirty || saving}
            onClick={() => {
              setSaving(true)
              void window
                .kura!.nasScope.save(draft)
                .then((next) => {
                  setScope(next)
                  setDraft(next)
                  toast.notify({ title: '已保存', description: '新的范围对下一个请求立即生效', tone: 'success' })
                })
                .catch((caught: Error) => toast.notify({ title: '保存失败', description: caught.message, tone: 'error', duration: 0 }))
                .finally(() => setSaving(false))
            }}
          >
            {saving ? '保存中…' : '保存'}
          </Button>
        </div>
      </SettingsGroup>

      <SettingsGroup title="可见性自检">
        <SettingsCard
          wide
          icon={<ScanSearch {...icon} size={20} />}
          title="检查一个路径"
          description="按已保存的规则，看它能不能被看到、写入，以及是哪条规则决定的"
        >
          <form
            className="kura-set-add kura-rules__add"
            onSubmit={(event) => {
              event.preventDefault()
              void window
                .kura!.nasScope.check(probe)
                .then(setProbeResult)
                .catch((caught: Error) => toast.notify({ title: '自检失败', description: caught.message, tone: 'error' }))
            }}
          >
            <TextField label="NAS 路径" value={probe} onChange={(e) => setProbe(e.target.value)} spellCheck={false} />
            <Button type="submit" size="sm" variant="secondary">
              检查
            </Button>
            <Button size="sm" variant="ghost" icon={<Folder {...icon} />} data-testid="probe-picker-open" onClick={() => setProbePickerOpen(true)}>
              浏览…
            </Button>
          </form>
          {probeResult && (
            <p className="kura-dav__probe" data-testid="scope-probe" data-visibility={probeResult.visibility}>
              <StatusBadge tone={probeResult.visibility === 'full' ? 'success' : probeResult.visibility === 'ancestor' ? 'warning' : 'neutral'} size="sm">
                {probeResult.visibility === 'full' ? (probeResult.writable ? '可见 · 可写' : '可见 · 只读') : probeResult.visibility === 'ancestor' ? '仅路过' : '不可见'}
              </StatusBadge>
              <code>{probeResult.path}</code>
              <span>{probeResult.reason}</span>
            </p>
          )}
        </SettingsCard>
        <DirPicker open={probePickerOpen} onOpenChange={setProbePickerOpen} title="选择要自检的目录" onPick={setProbe} />
      </SettingsGroup>
    </>
  )
}

export function FilesView({ connection }: { connection: ConnectionSummary }) {
  const history = useMemo(() => directoryHistory(connection), [connection.uglinkId, connection.ugreenUser])
  const [tab, setTab] = useState('browse')
  return (
    <HistoryContext.Provider value={history} key={JSON.stringify([connection.uglinkId, connection.ugreenUser])}>
      <MotionTabs
        label="文件"
        value={tab}
        onValueChange={setTab}
        items={[
          { value: 'browse', label: '浏览', icon: <Folder {...icon} />, content: <Browser /> },
          { value: 'dav', label: '本机 WebDAV', icon: <HardDrive {...icon} />, content: <LocalDavPanel /> },
        ]}
      />
    </HistoryContext.Provider>
  )
}
