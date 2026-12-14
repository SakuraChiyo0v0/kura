import { SelfCheck } from './selfcheck.js'
import { readJson, writeJsonAtomic } from '../../../src/core/store.js'
import type { AutoUpdateRunResult, AutoUpdateStatus } from '../../../src/core/docker-types.js'
import type { DockerEngine } from './engine.js'
import { runCompose, type ComposeRun } from './compose.js'
import { ProjectLocks } from './locks.js'
import { runSelfUpdate, type SelfUpdateTarget } from './selfupdate.js'
import { selfProject, type DockerService } from './service.js'

/**
 * 按项目的自动更新（`state/autoupdate.json`）。
 *
 * 为什么放在 kura-server 的 `serve()` 进程里，而不是单起一个容器：
 * 这个进程本来就 7×24 常驻（`restart: unless-stopped`）、本来就挂着 docker.sock 与项目目录，
 * 自动更新要的东西它全都有。单起容器要跟着发布第二个镜像、多一份配置，而隔离并没有变强
 * —— 它照样得挂 docker.sock，权限完全一样。
 *
 * 语义跟 watchtower 的 label 模式对齐，但开关存在 Kura 这边（`state/autoupdate.json`），
 * 不去动别人的 compose 文件：给项目打标签要改宿主的 yaml，Kura 不该去改它管的项目文件。
 *
 * **每轮先问再拉**：`checkUpdate` 只问仓库 digest、不拉镜像（和界面上「检查更新」同一个口径），
 * 只有真有变化才 `pull` + `up -d`。没变化就什么都不做，不留无谓的容器重建。
 *
 * **Kura 自己（`selfProject`）也归这里管，默认开**：但它不能像别的项目那样在本进程里跑 compose
 * —— 那条命令会把执行它的自己停掉。所以它走 `selfupdate.ts` 那条路（短命兄弟容器）。
 * 这样 watchtower 对 kura-server 就不再是必需的（用户 2026-10-16 明确要的）。
 */

/** Kura 只管这些目录下的项目（跟 DockerService.kindOf 的 managed 一致）：别的项目连 compose 文件都读不到。 */
const updateableKinds = new Set(['managed', 'appstore'])

/** 调度间隔；也可以当成「多久问一次仓库」。 */
export const defaultIntervalMs = 6 * 60 * 60 * 1000

interface AutoUpdateFile {
  version: 1
  /** 开了自动更新的项目名。默认只有 Kura 自己（见 defaultProjects）。 */
  projects: string[]
}

/** 新装/没状态文件时的默认：只有 Kura 自己开着（别的项目一律要手动 opt-in）。 */
export const defaultProjects = [selfProject]

export interface AutoUpdateOptions {
  engine: DockerEngine
  service: DockerService
  /** 状态文件；不传就是一个纯内存的（测试用） */
  file?: string
  intervalMs?: number
  /** 测试注入 */
  compose?: typeof runCompose
  /** 自更新的执行器（短命兄弟容器）；测试注入 */
  selfUpdate?: typeof runSelfUpdate
  /**
   * 自更新要用的信息，只留 **docker.sock 的宿主路径**；不给 = 不能更新自己。
   *
   * 项目目录（`dir`）与 compose 文件每轮从 kura-server 自己容器的标签里读（见 `runSelf`），
   * 不再从这里传默认值 —— `/volume1/docker/kura-server` 那个默认值只是碰巧对上过，
   * 换目录部署就得记着配环境变量。镜像名同样是每轮动态拿。
   */
  self?: Pick<SelfUpdateTarget, 'socketPath'> | (() => Pick<SelfUpdateTarget, 'socketPath'>)
  /** 与界面操作共用的项目锁；不给就自己造一个（测试用） */
  locks?: ProjectLocks
  onResult?: (result: AutoUpdateRunResult) => void
  log?: (message: string, fields?: Record<string, unknown>) => void
}

/** 当前正在更新、不让第二轮插进来的项目。 */
export class AutoUpdate {
  private readonly selfCheck: SelfCheck
  private projects: Set<string>
  private lastRunAt = 0
  private lastResult: AutoUpdateRunResult[] = []
  private timer?: ReturnType<typeof setInterval>
  private running = false
  private readonly file?: string
  private readonly intervalMs: number
  private readonly compose: typeof runCompose
  private readonly selfUpdate: typeof runSelfUpdate
  private readonly locks: ProjectLocks
  private readonly log: (message: string, fields?: Record<string, unknown>) => void

  constructor(private readonly options: AutoUpdateOptions) {
    this.file = options.file
    this.intervalMs = options.intervalMs ?? defaultIntervalMs
    this.compose = options.compose ?? runCompose
    this.selfUpdate = options.selfUpdate ?? runSelfUpdate
    this.locks = options.locks ?? new ProjectLocks()
    this.log = options.log ?? (() => {})
    this.selfCheck = new SelfCheck(options.engine, options.file && options.file + '.self.json', (result) => {
      this.lastResult = [...this.lastResult.filter((r) => r.project !== result.project), result]
      this.lastRunAt = result.at
      this.options.onResult?.(result)
    }, this.log)
    const doc = options.file ? readJson<AutoUpdateFile>(options.file) : undefined
    // 读到了就用文件里的（哪怕空数组 —— 用户全关了就是这个意思）；读不到才是默认（Kura 自己开着）
    this.projects = new Set(
      Array.isArray(doc?.projects) ? doc.projects.filter((p) => typeof p === 'string') : defaultProjects,
    )
  }

  status(): AutoUpdateStatus {
    return { selfUpdate: this.selfCheck.result, projects: [...this.projects].sort(), lastRunAt: this.lastRunAt, lastResult: [...this.lastResult], running: this.running }
  }

  isOn(name: string): boolean {
    return this.projects.has(name)
  }

  /**
   * 开 / 关一个项目的自动更新。落盘失败就不改内存 —— 否则界面显示「已开」、重启后却没了，
   * 是 store.ts 顶部记的那类最难查的不一致。
   */
  set(name: string, on: boolean): AutoUpdateStatus {
    const next = new Set(this.projects)
    if (on) next.add(name)
    else next.delete(name)
    this.persist(next)
    this.projects = next
    return this.status()
  }

  private persist(next: Set<string>): void {
    if (!this.file) return
    writeJsonAtomic(this.file, { version: 1, projects: [...next].sort() } satisfies AutoUpdateFile)
  }

  /** 起调度：跟 watchdog 一个套路（重入保护 + unref，不让它拖住进程退出）。 */
  start(): () => void {
    if (this.timer || this.intervalMs <= 0) return () => {}
    this.selfCheck.start()
    this.timer = setInterval(() => void this.tick(), this.intervalMs)
    this.timer.unref?.()
    return () => this.stop()
  }

  stop(): void {
    this.selfCheck.stop()
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  /** 跑一轮。上一轮还没结束就直接跳过（重入保护）。 */
  async tick(): Promise<AutoUpdateRunResult[]> {
    if (this.running) return []
    this.running = true
    try {
      const names = [...this.projects].sort()
      if (names.length === 0) return []
      const results: AutoUpdateRunResult[] = []
      for (const name of names) {
        // 每个项目自己兜住错误：一个项目出问题不该让同一轮里其余项目都不跑
        try {
          if (name === selfProject && this.selfCheck.result?.pending) {
            await this.selfCheck.verify()
            results.push(this.selfCheck.result!)
            continue
          }
          const result = await this.updateProject(name)
          if (result) results.push(result)
        } catch (error) {
          const reason = `更新出错：${(error as Error).message}`
          this.log('自动更新：项目出错', { 项目: name, err: reason })
          const result: AutoUpdateRunResult = { project: name, images: [], ok: false, reason, at: Date.now() }
          results.push(result)
          this.options.onResult?.(result)
        }
      }
      this.lastRunAt = Date.now()
      this.lastResult = results
      return results
    } finally {
      this.running = false
    }
  }

  /** 更新一个项目；没变化返回 undefined（不往结果里塞一堆「没变」）。 */
  private async updateProject(name: string): Promise<AutoUpdateRunResult | undefined> {
    const at = Date.now()
    let project: Awaited<ReturnType<DockerService['project']>>
    try {
      project = await this.options.service.project(name)
    } catch (error) {
      return { project: name, images: [], ok: false, reason: `找不到这个项目：${(error as Error).message}`, at }
    }
    // Kura 自己：kindOf 返回 'self'，不在 updateableKinds 里，走单独的这条路。
    // 它不能在本进程里跑 compose（那条命令会把执行它的自己停掉），交给短命兄弟容器。
    const isSelf = name === selfProject || project.kind === 'self'
    // 别的项目：external 的连 compose 文件都读不到（kindOf 的口径）
    if (!isSelf && !updateableKinds.has(project.kind)) {
      return { project: name, images: [], ok: false, reason: `这个项目不在项目目录里，Kura 动不了它（${project.dir}）`, at }
    }

    const members = await this.projectImages(name)
    const images = [...new Set(members.map((m) => m.image).filter(Boolean))].sort()
    const digests = new Map<string, string>()
    if (images.length === 0) return undefined

    const changed: string[] = []
    const unknown: string[] = []
    for (const image of images) {
      try {
        const check = await this.options.service.checkUpdate(image)
        if (check.remote && check.status !== 'unknown') digests.set(image, check.remote)
        if (check.status === 'update') changed.push(image)
        else if (check.status === 'unknown') unknown.push(`${image}（${check.reason}）`)
      } catch {
        unknown.push(image)
      }
    }
    if (changed.length === 0) {
      // 「仓库问不到」不能当成「都是最新的」：那两个结论对用户不一样。
      // 有 unknown 却不说话，就是一次静默失败（界面上会一直显示「都是最新的」）。
      if (unknown.length > 0) {
        return { project: name, images: [], ok: false, reason: `问不到仓库，没法判断：${unknown.join('；')}`, at }
      }
      return undefined
    }

    this.log('自动更新：发现新版本', { 项目: name, 镜像: changed })
    const targets = members.map((m) => ({ name: m.name, digest: digests.get(m.image) ?? '' }))
    if (isSelf && targets.some((t) => !t.name || !t.digest)) {
      return { project: name, images: changed, ok: false, reason: '无法确认所有自更新容器的目标版本', at }
    }
    const output: { ok: boolean; reason: string; helper?: string } = isSelf
      ? await this.runSelf(name, project, images)
      : await this.runCompose(name, project)
    const helper = output.helper
    const result: AutoUpdateRunResult = {
      project: name, images: changed, ok: output.ok, reason: output.reason, at: Date.now(),
      ...(helper ? { pending: true } : {}),
    }
    if (isSelf) this.selfCheck.record(result, helper, targets)
    this.options.onResult?.(result)
    this.log(helper ? '自更新：等待核验' : '自动更新：完成', { 项目: name, 镜像: changed, 原因: result.reason || undefined })
    return result
  }

  /**
   * 更新 Kura 自己：交给一个不属于这个 compose 项目的短命兄弟容器（见 selfupdate.ts）。
   *
   * 注意这里**拿不到最终结果** —— `docker run -d` 一返回，兄弟容器才刚起来，几秒后它才会
   * 把 kura-server 停掉重建，那时候本进程已经没了。所以这个返回值只表示「兄弟容器起来了没有」，
   * 不是「更新成功了没有」。由 SelfCheck 在重建前后核对运行实例。
   */
  private async runSelf(name: string, project: { dir: string; configFiles: string[] }, images: string[]): Promise<{ ok: false; reason: string; helper?: string }> {
    const configured = this.options.self
    if (!configured) return { ok: false, reason: '没配自更新要用的信息（docker.sock），更新不了自己' }
    // 允许给一个 getter：socket 的宿主路径要等探到了才知道（见 socket.ts 顶部）
    let self: Pick<SelfUpdateTarget, 'socketPath'>
    try {
      self = typeof configured === 'function' ? configured() : configured
    } catch (error) {
      return { ok: false, reason: `现在拿不到 docker.sock，更新不了自己：${(error as Error).message}` }
    }
    // 兄弟容器用的镜像 = kura-server 自己那个。不硬编码名字，从它容器的 image 标签拿
    // （kura-server 与 kura-shell 是同一个镜像，去重后这里就一个）
    const image = images[0]
    if (!image) return { ok: false, reason: '不知道自己的镜像是什么，更新不了自己' }
    // 项目目录与 compose 文件**来自容器标签**（DockerService 就是这么聚合的），不是猜的默认值。
    // 读不到说明 kura-server 不是 compose 起的（`docker run` 的老独立容器），那就实话实说：
    // 以前这时会拿 `/volume1/docker/kura-server` 去跑，目录不对等于在错的地方部署。
    if (!project.dir || project.configFiles.length === 0) {
      return { ok: false, reason: 'kura-server 不是用 compose 起的（容器上没有项目标签），不知道在哪更新；请在 NAS 上手动更新' }
    }
    // 本进程里那把项目锁对兄弟容器没用（不同进程），但界面操作那条路仍然该被挡着 ——
    // 用户此刻手动「重启」kura-server 本来也被 assertMutable 拒了，这里是双保险
    const run = this.selfUpdate({ ...self, name, dir: project.dir, configFiles: project.configFiles, image })
    let tail = ''
    run.onOutput((text) => {
      tail = (tail + text).slice(-2000)
    })
    const code = await run.done
    if (code !== 0) {
      const lines = tail.split('\n').map((l) => l.trim()).filter(Boolean)
      return { ok: false, reason: `起不了更新用的容器：${lines.at(-1) ?? `退出码 ${code}`}` }
    }
    this.log('自更新：兄弟容器已起', { 容器: run.container })
    return { ok: false, helper: run.container, reason: '自更新已启动，等待核对运行版本和健康状态' }
  }

  /**
   * 保留每个容器与镜像的对应关系，查询仓库时再去重。
   *
   * 容器的 `Image` 字段**不保证**是标签：compose 重建过一次之后，有的容器会记成
   * `sha256:<id>`（实测 kura-shell 就是这样）。按 ID 问仓库永远问不到，于是整个项目被判定成
   * 「unknown」，自更新直接放弃 —— 0.11.3 在 NAS 上就是这么卡住的。
   * 这里把 ID 换回镜像表里的一个标签；换不回来（悬空镜像）就**跳过**：
   * 它没有可比的东西，不该拖累项目里其它镜像的更新判断。
   */
  private async projectImages(name: string): Promise<Array<{ name: string; image: string }>> {
    const raw = await this.options.engine.listContainers()
    const members: Array<{ name: string; image: string }> = []
    for (const c of raw) {
      // 自己的容器可能没有 compose 项目标签（`docker run` 起的那种），按容器名认
      // —— 与 DockerService.projectsFrom 认自己的口径保持一致
      const isSelfContainer = name === selfProject && (c.Names ?? []).some((n) => n.replace(/^\//, '') === selfProject)
      if (!isSelfContainer && c.Labels?.['com.docker.compose.project'] !== name) continue
      members.push({ name: c.Names?.[0]?.replace(/^\//, '') ?? '', image: c.Image })
    }

    const idLike = members.filter(({ image: ref }) => /^sha256:/.test(ref) || /^[0-9a-f]{64}$/.test(ref))
    if (idLike.length > 0) {
      const tagsById = new Map<string, string[]>()
      try {
        for (const image of await this.options.engine.listImages()) {
          const tags = (image.RepoTags ?? []).filter((tag) => tag !== '<none>:<none>').sort()
          if (tags.length > 0) tagsById.set(image.Id, tags)
        }
      } catch (error) {
        // 读不到镜像表：保留原样，让 checkUpdate 照旧标 unknown —— 不猜
        this.log('自动更新：读不到镜像表', { err: (error as Error).message })
      }
      for (const member of idLike) {
        const ref = member.image
        const id = ref.startsWith('sha256:') ? ref : `sha256:${ref}`
        const tags = tagsById.get(id)
        member.image = tags?.[0] ?? ''
      }
    }

    // 一个容器都没起过的项目（刚建、还没 up）没有镜像可比，跳过
    return members
  }

  /** pull + up -d。先拉再起 —— 拉失败就不该动在跑的那些。 */
  private async runCompose(name: string, project: { dir: string; configFiles: string[] }): Promise<{ ok: boolean; reason: string }> {
    // 和界面操作共用一把锁：更新在 pull + up 的时候用户点「重启」会被挡下（反过来也一样）。
    // 拿不到锁不算失败 —— 说明用户正在手动动这个项目，这一轮跳过它，下一轮再来。
    if (this.locks.has(name)) return { ok: false, reason: '用户正在手动操作这个项目，这一轮跳过' }
    return this.locks.run(name, () => this.composeProject(name, project))
  }

  private async composeProject(name: string, project: { dir: string; configFiles: string[] }): Promise<{ ok: boolean; reason: string }> {
    const target = { name, dir: project.dir, configFiles: project.configFiles }
    for (const action of ['pull', 'up'] as const) {
      // runCompose 在目录不可达时是**同步抛**的（compose.ts）。这里接住：
      // 一个项目的目录出问题不该冒到 tick()，把同一轮里其余项目也带倒。
      let run: ComposeRun
      try {
        run = this.compose(target, action)
      } catch (error) {
        return { ok: false, reason: `compose ${action} 起不来：${(error as Error).message}` }
      }
      let tail = ''
      run.onOutput((text) => {
        tail = (tail + text).slice(-4000)
      })
      const code = await run.done
      if (code !== 0) {
        const lines = tail.split('\n').map((l) => l.trim()).filter(Boolean)
        const reason = lines.at(-1) ?? `compose ${action} 退出码 ${code}`
        return { ok: false, reason: `compose ${action} 失败：${reason}` }
      }
    }
    return { ok: true, reason: '' }
  }
}
