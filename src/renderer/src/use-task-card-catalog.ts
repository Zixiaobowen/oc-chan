import { useCallback, useEffect, useRef, useState } from 'react'
import type { TaskCardCatalog } from '../../shared/task-cards'

export interface TaskCardCatalogState {
  projectPath: string
  setProjectPath(path: string): void
  catalog: TaskCardCatalog | null
  fetchedAt: Date | null
  error: string | null
  loading: boolean
  requestRefresh(): void
}

const projectPathKey = 'oc.taskCards.projectPath'

/** Retains the last successful catalog while the window is paused or on another page. */
export function useTaskCardCatalog(active: boolean, refreshRevision: number): TaskCardCatalogState {
  const [catalog, setCatalog] = useState<TaskCardCatalog | null>(null)
  const [projectPath, updatePath] = useState(() => {
    try { return localStorage.getItem(projectPathKey) ?? '' }
    catch { return '' }
  })
  const setProjectPath = useCallback((path: string) => {
    try {
      if (path) localStorage.setItem(projectPathKey, path)
      else localStorage.removeItem(projectPathKey)
    } catch (failure) {
      setError(String(failure))
      return
    }
    updatePath(path)
    setCatalog(null)
    setFetchedAt(null)
    setError(null)
  }, [])
  const [fetchedAt, setFetchedAt] = useState<Date | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [manualRefresh, setManualRefresh] = useState(0)
  const inFlight = useRef<Promise<TaskCardCatalog> | null>(null)
  const requestRefresh = useCallback(() => setManualRefresh(value => value + 1), [])

  useEffect(() => {
    if (!active) return
    let current = true
    let timer: number | undefined
    async function refresh() {
      setLoading(true)
      try {
        // A new refresh or resume must read after any earlier in-flight call.
        // Only the newest live effect can publish its result or schedule polling.
        if (inFlight.current) await inFlight.current.catch(() => undefined)
        if (!current) return
        if (!window.taskCards) throw new Error('Task card API unavailable / 任务卡接口不可用')
        const request = window.taskCards.list(projectPath)
        inFlight.current = request
        try {
          const data = await request
          if (current) { setCatalog(data); setFetchedAt(new Date()); setError(null) }
        } finally {
          if (inFlight.current === request) inFlight.current = null
        }
      } catch (failure) {
        if (current) setError(String(failure))
      } finally {
        if (current) {
          setLoading(false)
          timer = window.setTimeout(() => { void refresh() }, 5000)
        }
      }
    }
    void refresh()
    return () => { current = false; window.clearTimeout(timer) }
  }, [active, refreshRevision, manualRefresh, projectPath])

  return { catalog, fetchedAt, error, loading: active && loading, requestRefresh, projectPath, setProjectPath }
}
