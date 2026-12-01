import { useId, useState, type HTMLAttributes, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'

/**
 * Windows 11 风格的设置卡片（对照 Windows Community Toolkit 的 SettingsCard / SettingsExpander）。
 *
 * - 一个设置一张卡：左边图标 + 标题 + 一行说明，控件靠右；窄了控件自己换到下一行。
 * - 有子选项的用 SettingsExpander：头一行放主控件，子选项一行一项收在下面，只嵌一层。
 * - 卡片里的 Sakura 字段（TextField / SelectField / SwitchField）把自己的标签藏起来：
 *   标题已经写在卡片左边，再显示一遍就是现在「标签 + 说明 + 输入框」挤成一团的样子。
 *   标签只是视觉隐藏，读屏与冒烟按标签找控件照样找得到。
 */

interface SettingsGroupProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title?: ReactNode
  /** 标题右侧的附属信息（状态徽标之类） */
  actions?: ReactNode
  children: ReactNode
}

/** 一组设置：小标题 + 卡片堆，卡片之间 4px 缝 */
export function SettingsGroup({ title, actions, children, className, ...rest }: SettingsGroupProps) {
  const headingId = useId()
  return (
    <section className={`kura-set-group ${className ?? ''}`.trim()} aria-labelledby={title ? headingId : undefined} {...rest}>
      {title && (
        <header className="kura-set-group__head">
          <h2 id={headingId}>{title}</h2>
          {actions}
        </header>
      )}
      <div className="kura-set-group__stack">{children}</div>
    </section>
  )
}

interface SettingsCardProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  /** 靠右的控件 */
  children?: ReactNode
  /** 控件要整行宽（分段选择、长输入框）时设 true，控件落到标题下面 */
  wide?: boolean
}

export function SettingsCard({ icon, title, description, children, wide, className, ...rest }: SettingsCardProps) {
  return (
    <div className={`kura-set-card ${wide ? 'kura-set-card--wide' : ''} ${className ?? ''}`.trim()} {...rest}>
      <SettingsHeader icon={icon} title={title} description={description} />
      {children != null && children !== false && <div className="kura-set-control">{children}</div>}
    </div>
  )
}

function SettingsHeader({ icon, title, description }: { icon?: ReactNode; title: ReactNode; description?: ReactNode }) {
  return (
    <>
      {icon && <span className="kura-set-card__icon">{icon}</span>}
      <div className="kura-set-card__text">
        <div className="kura-set-card__title">{title}</div>
        {description && <div className="kura-set-card__desc">{description}</div>}
      </div>
    </>
  )
}

interface SettingsExpanderProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  /** 头一行靠右的主控件（开关、计数、按钮） */
  control?: ReactNode
  defaultOpen?: boolean
  /** 受控展开：有未保存改动时调用方可以强制展开，免得保存按钮被折叠在里面 */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** 子选项；为空时不显示展开箭头 */
  children?: ReactNode
}

export function SettingsExpander({ icon, title, description, control, defaultOpen = false, open: openProp, onOpenChange, children, className, ...rest }: SettingsExpanderProps) {
  const [openState, setOpenState] = useState(defaultOpen)
  // 受控值只能"强制打开"，不能锁死箭头：调用方传 true 时强制展开，否则由用户点击决定。
  // 曾经写成 openProp ?? openState，于是 open={cond}（永远是布尔值）把箭头变成死控件 ——
  // 关掉开关后子项再也打不开，错误信息和保存按钮被折叠在里面，用户完全够不着。
  const open = openProp === true || openState
  const setOpen = (next: boolean) => {
    setOpenState(next)
    onOpenChange?.(next)
  }
  const panelId = useId()
  const hasChildren = children != null && children !== false
  return (
    <div className={`kura-set-expander ${className ?? ''}`.trim()} data-open={(open && hasChildren) || undefined} {...rest}>
      <div className="kura-set-card">
        <SettingsHeader icon={icon} title={title} description={description} />
        <div className="kura-set-control">
          {control}
          {hasChildren && (
            <button
              type="button"
              className="kura-set-expander__toggle"
              aria-expanded={open}
              aria-controls={panelId}
              aria-label={open ? '收起' : '展开'}
              onClick={() => setOpen(!open)}
            >
              <ChevronDown size={16} strokeWidth={1.7} aria-hidden />
            </button>
          )}
        </div>
      </div>
      {hasChildren && open && (
        <div className="kura-set-expander__panel" id={panelId}>
          {children}
        </div>
      )}
    </div>
  )
}

interface SettingsRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  title?: ReactNode
  description?: ReactNode
  children?: ReactNode
  /** 内容占满整行（列表项、表单） */
  wide?: boolean
}

/** 展开卡片里的一行子选项 */
export function SettingsRow({ title, description, children, wide, className, ...rest }: SettingsRowProps) {
  return (
    <div className={`kura-set-row ${wide ? 'kura-set-row--wide' : ''} ${className ?? ''}`.trim()} {...rest}>
      {title != null && (
        <div className="kura-set-card__text">
          <div className="kura-set-card__title">{title}</div>
          {description && <div className="kura-set-card__desc">{description}</div>}
        </div>
      )}
      {children != null && children !== false && <div className="kura-set-control">{children}</div>}
    </div>
  )
}

/** 展开卡片底部的「撤销 / 保存」行：只在有改动时出现，避免一页挂满灰掉的按钮 */
export function SettingsFooter({ children, className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={`kura-set-footer ${className ?? ''}`.trim()} {...rest}>
      {children}
    </div>
  )
}
