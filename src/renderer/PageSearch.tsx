import { useEffect, useState } from 'react'
import { CommandPalette } from '@sakura-ui/react'
import { pages, type PageId } from './pages.js'

const aliases: Partial<Record<PageId, string[]>> = {
  files: ['目录', '文件夹', '收藏'], settings: ['主题', '自动启动', '更新', 'MCP'],
  terminal: ['shell', '命令行'], modules: ['网盘', '盘符'], mirror: ['端口转发'],
}
const items = pages.map(({ id, label, icon, summary }) => ({
  id, label, icon, description: summary, keywords: [id, ...(aliases[id] ?? [])],
}))

export function PageSearch({ onNavigate }: { onNavigate: (id: PageId) => void }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || !event.ctrlKey ||
          event.altKey || event.metaKey || event.shiftKey || event.key.toLowerCase() !== 'k') return
      // 保留终端的清行键和编辑器自己的快捷键。
      if (document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open], dialog[open]') ||
          (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable], .xterm'))) return
      event.preventDefault()
      setOpen(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return (
    <div onKeyDownCapture={event => {
      // 输入法选词时，回车和方向键属于候选窗口。
      if (event.nativeEvent.isComposing || event.keyCode === 229) event.stopPropagation()
    }}>
      <CommandPalette
        items={items} open={open} onOpenChange={setOpen}
        title="快速前往" triggerLabel="快速前往  Ctrl+K"
        placeholder="搜索页面或功能，如 WebDAV、容器、端口…"
        description="按页面名称或功能查找。"
        onAction={id => onNavigate(id as PageId)}
      />
    </div>
  )
}
