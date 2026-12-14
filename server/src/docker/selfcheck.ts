import { readJson, writeJsonAtomic } from '../../../src/core/store.js'
import type { AutoUpdateRunResult } from '../../../src/core/docker-types.js'
import type { DockerEngine } from './engine.js'

export interface SelfTarget {
  name: string
  digest: string
}

interface Receipt {
  result: AutoUpdateRunResult
  helper: string
  targets: SelfTarget[]
}

/** 自动更新会中断当前进程。把预期版本留在状态目录，重启后只看实际在跑的镜像。 */
export class SelfCheck {
  private receipt?: Receipt
  private timer?: ReturnType<typeof setTimeout>
  private watching = false
  private checking = false

  constructor(
    private readonly engine: DockerEngine,
    private readonly file: string | undefined,
    private readonly finish: (result: AutoUpdateRunResult) => void,
    private readonly log: (message: string, fields?: Record<string, unknown>) => void,
  ) {
    if (file) this.receipt = readJson<Receipt>(file)
  }

  get result() { return this.receipt?.result }

  record(result: AutoUpdateRunResult, helper = '', targets: SelfTarget[] = []): void {
    const receipt = { result, helper, targets }
    if (this.file) writeJsonAtomic(this.file, receipt)
    this.receipt = receipt
    this.schedule()
  }

  start(): void {
    this.watching = true
    this.schedule()
  }

  stop(): void {
    this.watching = false
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private schedule(): void {
    if (!this.watching || this.timer || !this.result?.pending) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.verify().catch((e: Error) => this.log('自更新核验出错', { err: e.message })).finally(() => this.schedule())
    }, 5000)
    this.timer.unref?.()
  }

  private async mismatch({ helper, targets }: Receipt): Promise<string> {
    const containers = await this.engine.listContainers()
    const named = (name: string) => containers.find((c) => c.Names?.includes('/' + name))
    if (named(helper)) return '更新任务尚未退出'
    if (!targets.length) return '缺少目标版本'
    for (const { name, digest } of targets) {
      const c = named(name)
      if (!c?.ImageID || c.State !== 'running') return name + ' 尚未运行'
      // 标签可能已被 pull 移到新版本，旧容器却还在跑。必须按运行实例的 ImageID 核对。
      const image = await this.engine.inspectImage(c.ImageID)
      if (!image.RepoDigests?.some((ref) => ref.endsWith('@' + digest))) return name + ' 未运行目标镜像'
      const { State } = await this.engine.inspectContainer(c.Id)
      if (!State.Running || (State.Health && State.Health.Status !== 'healthy')) return name + ' 尚未就绪'
    }
    return ''
  }

  async verify(now = Date.now()): Promise<void> {
    const receipt = this.receipt
    if (!receipt?.result.pending || this.checking) return
    this.checking = true
    try {
      const reason = await this.mismatch(receipt).catch(() => '暂时无法读取 Docker 状态')
      if (this.receipt !== receipt || (reason && now - receipt.result.at < 600_000)) return
      const result = { ...receipt.result, pending: false, ok: !reason, at: now,
        reason: reason ? '自更新未能确认完成：' + reason : '' }
      this.record(result)
      this.finish(result)
    } finally {
      this.checking = false
    }
  }
}
