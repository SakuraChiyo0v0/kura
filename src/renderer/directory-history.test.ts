import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { directoryHistory } from './directory-history.js'

const connection = { uglinkId: 'nas', ugreenUser: 'user' }
beforeEach(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) })
})
afterEach(() => { vi.unstubAllGlobals() })

it('按 NAS 和账号隔离浏览目录和最近选择', () => {
  const h = directoryHistory(connection)
  h.visit('/docs')
  h.pick('/private')
  expect(directoryHistory(connection).last()).toBe('/docs')
  expect(directoryHistory(connection).recent()).toEqual(['/private'])
  for (const other of [{ ...connection, uglinkId: 'other' }, { ...connection, ugreenUser: 'other' }]) {
    expect(directoryHistory(other).last()).toBe('/')
    expect(directoryHistory(other).recent()).toEqual([])
  }
  h.visit('/')
  expect(h.last()).toBe('/')
})

it('最近选择去重，最多保留三个，根目录不占名额', () => {
  const h = directoryHistory(connection)
  for (const path of ['/a', '/b', '/c', '/d', '/b', '/']) h.pick(path)
  expect(h.recent()).toEqual(['/b', '/d', '/c'])
})

it('忽略无效路径和损坏的缓存，存储失败不影响操作', () => {
  const h = directoryHistory(connection)
  h.visit('/a/../b')
  expect(h.last()).toBe('/')
  vi.stubGlobal('localStorage', { getItem: () => '{', setItem: () => { throw new Error('full') } })
  h.pick('/b')
  h.visit('/b')
  expect(h.last()).toBe('/')
  expect(h.recent()).toEqual([])
})

it('按设备和账号隔离收藏，支持去重和移除', () => {
  const h = directoryHistory(connection)
  expect(h.saveFavorites(['/docs', '/docs', '/video'])).toBe(true)
  expect(directoryHistory(connection).favorites()).toEqual(['/docs', '/video'])
  expect(directoryHistory({ ...connection, uglinkId: 'other' }).favorites()).toEqual([])
  expect(directoryHistory({ ...connection, ugreenUser: 'other' }).favorites()).toEqual([])
  h.saveFavorites(['/video'])
  expect(h.favorites()).toEqual(['/video'])
})
