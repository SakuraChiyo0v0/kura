import type { ConnectionSummary } from '../shared/ipc.js'

// 浏览使用 WebDAV，范围选择器能看到白名单外的目录，不能把两种路径混用。
export function directoryHistory({ uglinkId, ugreenUser }: Pick<ConnectionSummary, 'uglinkId' | 'ugreenUser'>) {
  const prefix = 'kura.files.' + JSON.stringify([uglinkId, ugreenUser])
  function read(kind: string) {
    try {
      const paths: unknown = JSON.parse(localStorage.getItem(prefix + kind) ?? '[]')
      if (Array.isArray(paths)) {
        return paths.filter((p): p is string =>
          typeof p === 'string' && p.startsWith('/') && !p.includes('\\') &&
          !p.split('/').some(part => part === '.' || part === '..'))
      }
    } catch { /* 历史损坏或存储不可用时照常打开根目录 */ }
    return []
  }
  function write(kind: string, paths: string[]) {
    try {
      localStorage.setItem(prefix + kind, JSON.stringify(paths))
      return true
    } catch { return false }
  }
  return {
    favorites: () => read('.favorites'),
    saveFavorites: (paths: string[]) => write('.favorites', [...new Set(paths)]),
    last: () => read('.browser')[0] ?? '/',
    visit: (path: string) => write('.browser', [path]),
    recent: () => read('.picker').filter(p => p !== '/').slice(0, 3),
    pick(path: string) {
      if (path !== '/') write('.picker', [path, ...read('.picker').filter(p => p !== path)].slice(0, 3))
    },
  }
}
