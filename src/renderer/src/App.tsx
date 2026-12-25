import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Activity from 'kubai-icons-react/icons/activity'
import Bot from 'kubai-icons-react/icons/bot'
import CalendarClock from 'kubai-icons-react/icons/calendar-clock'
import Clipboard from 'kubai-icons-react/icons/clipboard'
import ChevronRight from 'kubai-icons-react/icons/chevron-right'
import Database from 'kubai-icons-react/icons/database'
import LayoutDashboard from 'kubai-icons-react/icons/layout-dashboard'
import List from 'kubai-icons-react/icons/list'
import MenuIcon from 'kubai-icons-react/icons/menu'
import Pause from 'kubai-icons-react/icons/pause'
import Pin from 'kubai-icons-react/icons/pin'
import Play from 'kubai-icons-react/icons/play'
import Sync from 'kubai-icons-react/icons/sync'
import Server from 'kubai-icons-react/icons/server'
import Settings from 'kubai-icons-react/icons/settings'
import { AGENT_DISCOVERY_INTERVAL_MS, type MonitorSection, type MonitorSnapshot, type MonitorUpdate, type SourceStatus } from '../../shared/types'
import { createEventView } from './EventsView'
import SourcePanels from './SourcePanels'
import SettingsView from './SettingsView'
import SidebarResizeHandle from './SidebarResizeHandle'
import { GeometrySaveErrors } from './SettingsSaveError'
import { UpdateNotice } from './UpdateSettings'
import { useI18n } from './i18n'
import { CollectionStatus, CollectorError, time } from './components'
import { agentTarget, navigationPage, parseNavigationTarget, type AppPage, type NavigationIntent, type NavigationTarget } from '../../shared/navigation'
import { createScheduleMemory, createTopologyMemory, initialAgentView, initialScheduleView,
  pruneTopologyMemory, reconcileAgentView, reconcileScheduleView, type ScrollPosition } from './view-state'
import { useSettings } from './settings'
import { monitorPlugins, createEmptySnapshot, monitorSections } from '../../shared/plugin-catalog'
import { PluginPage, PluginSlot, useRendererPlugins, type RendererContext } from './plugins'
import MarketplaceView, { type MarketplaceViewState } from './MarketplaceView'
import { useSystemPlugin } from './marketplace'
import SystemPluginNotice from './SystemPluginNotice'
import { isDesktopDocumentVisible, isHeadlessDesktop, scheduleDesktopUpdate } from './desktop-visibility'
import PluginNavigation from './PluginNavigation'
import TaskCardsView from './TaskCardsView'
import { initialTaskCardView } from '../../shared/task-cards'
import { useTaskCardCatalog } from './use-task-card-catalog'
import ProjectBoard, { type ProjectBoardView } from './ProjectBoard'

const initial = createEmptySnapshot()
const marketplacePlugins = monitorPlugins.filter(plugin => plugin.distribution === 'marketplace')
const titlebarLogo = new URL('../../../resources/brand/oc-chan-icon.svg', import.meta.url).href

export default function App() {
  const { t, language } = useI18n()
  const { snapshot: { settings: { plugins: preferences, sidebarCollapsed: savedSidebarCollapsed } }, update: updateSettings, saving: settingsSaving, error: settingsError } = useSettings()
  const { installed: systemInstalled, item: systemItem, snapshot: marketSnapshot, loading: marketLoading, failure: marketFailure } = useSystemPlugin()
  const installedPlugins = useMemo(() => marketplacePlugins.filter(plugin => marketSnapshot?.items.some(item =>
    item.manifest.id === plugin.id && item.manifest.section === plugin.section && item.installed)), [marketSnapshot])
  const plugins = useMemo(() => ({ ...preferences, system: systemInstalled === true && Boolean(systemItem?.enabled) && preferences.system }), [preferences, systemInstalled, systemItem?.enabled])
  const renderer = useRendererPlugins(plugins, systemInstalled === true)
  const displayTime = (value?: string) => time(value, language)
  const pages = [
    { id: 'overview', label: t('项目看板', 'Project board'), icon: LayoutDashboard, description: t('按项目查看工作进度、关联 Agent 和已完成的产物。', 'Follow project work, linked agents and completed artifacts.') },
    ...monitorPlugins.map(plugin => ({ id: plugin.page.id, label: t(...plugin.page.label), description: t(...plugin.page.description), icon: ({ agents: Bot, schedules: CalendarClock, events: List } as Partial<Record<MonitorSection, typeof Activity>>)[plugin.section] ?? Activity })),
    { id: 'task-cards', label: t('任务卡', 'Task cards'), icon: Clipboard, description: t('查看跨项目任务、依赖关系及 Agent 交接。', 'Inspect cross-project tasks, dependencies and agent handoffs.') },
    { id: 'plugins', label: t('插件', 'Plugins'), icon: Server, description: t('安装、更新与卸载本机采集插件。', 'Install, update and uninstall local collection plugins.') },
    { id: 'sources', label: t('数据来源', 'Data sources'), icon: Database, description: t('每个数字从哪里来，哪些范围尚不可见。', 'Where each number comes from and what remains outside visibility.') },
    { id: 'settings', label: t('设置', 'Settings'), icon: Settings, description: t('调整外观、文字与桌面行为。', 'Adjust appearance, typography and desktop behavior.') }
  ] as const
  const [page, setPageValue] = useState<AppPage>('overview')
  const [agentView, setAgentView] = useState(initialAgentView)
  const selectedPlugin = marketplacePlugins.find(plugin => plugin.page.id === page)
  const [scheduleView, setScheduleView] = useState(initialScheduleView)
  const [taskCardView, setTaskCardView] = useState(initialTaskCardView)
  const [boardView, setBoardView] = useState<ProjectBoardView>({ query: '', page: 0 })
  const [taskCardReveal, setTaskCardReveal] = useState<string | null>(null)
  const clearTaskCardReveal = useCallback(() => setTaskCardReveal(null), [])
  const [taskCardRefresh, setTaskCardRefresh] = useState(0)
  const [eventView, setEventView] = useState(createEventView)
  const [marketView, setMarketView] = useState<MarketplaceViewState>({ search: '', filter: 'all' })
  const [topologyMemory] = useState(createTopologyMemory)
  const [scheduleMemory] = useState(createScheduleMemory)
  const pageRef = useRef(page)
  pageRef.current = page
  const content = useRef<HTMLElement>(null)
  const pageScroll = useRef<Record<AppPage, ScrollPosition>>(Object.fromEntries(pages.map(item => [item.id, { top: 0, left: 0 }])) as Record<AppPage, ScrollPosition>)
  const restoringScroll = useRef(false)
  const setPage = useCallback((next: AppPage) => {
    const element = content.current
    if (element) {
      const saved = pageScroll.current[pageRef.current]
      saved.top = element.scrollTop
      saved.left = element.scrollLeft
    }
    setPageValue(next)
  }, [])
  const [intent, setIntent] = useState<NavigationIntent | null>(null)
  const [sourceTarget, setSourceTarget] = useState<Extract<NavigationTarget, { kind: 'source' }> | null>(null)
  const navigationSequence = useRef(0)
  const focusedSource = useRef<NavigationTarget | null>(null)
  const receivedNavigation = useRef(0)
  const openTarget = useCallback((target: NavigationTarget) => {
    setPage(navigationPage(target))
    setIntent(target.kind === 'agent' || target.kind === 'schedule' ? { sequence: ++navigationSequence.current, target } : null)
    if (target.kind === 'source') setSourceTarget(target)
  }, [setPage])
  const consumeIntent = useCallback((sequence: number) => {
    setIntent(current => current?.sequence === sequence ? null : current)
  }, [])
  const [compactNavigation, setCompactNavigation] = useState(() => window.matchMedia('(max-width: 760px)').matches)
  const navigation = useRef<HTMLElement>(null)
  const topbar = useRef<HTMLElement>(null)
  const navigationToggle = useRef<HTMLButtonElement>(null)
  const navigationFocus = useRef<HTMLElement | null>(null)
  const sidebarToggle = useRef<HTMLButtonElement>(null)
  const topbarTabs = useRef<HTMLElement>(null)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(savedSidebarCollapsed)
  const sidebarCollapsedRef = useRef(sidebarCollapsed)
  useLayoutEffect(() => {
    // Ignore intermediate acknowledgements while the latest toggle is still queued.
    if (settingsSaving) return
    sidebarCollapsedRef.current = savedSidebarCollapsed
    setSidebarCollapsed(savedSidebarCollapsed)
  }, [savedSidebarCollapsed, settingsSaving, settingsError])
  const sidebarHidden = sidebarCollapsed && !compactNavigation
  function toggleSidebar(next = !sidebarCollapsedRef.current) {
    if (next === sidebarCollapsedRef.current) return
    sidebarCollapsedRef.current = next
    setSidebarCollapsed(next)
    void updateSettings({ sidebarCollapsed: next })
    sidebarToggle.current?.focus({ preventScroll: true })
  }
  const toggleSidebarRef = useRef(toggleSidebar)
  toggleSidebarRef.current = toggleSidebar
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!event.metaKey || !event.ctrlKey || event.altKey || event.shiftKey || event.code !== 'KeyS' || event.repeat) return
      event.preventDefault()
      if (compactNavigation) navigationToggle.current?.click()
      else toggleSidebarRef.current()
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [compactNavigation])
  const [storedSnapshot, setSnapshot] = useState(initial)
  const snapshot = systemInstalled === true ? storedSnapshot : { ...storedSnapshot, system: initial.system }
  const [pausedAt, setPausedAt] = useState<number | null>(null)
  const paused = pausedAt !== null
  const [bridgeError, setBridgeError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [pinned, setPinned] = useState<boolean | null>(null)
  const [pinBusy, setPinBusy] = useState(true)
  const [pinError, setPinError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    async function readPin() {
      try {
        if (!window.desktopSettings) throw new Error('未连接桌面窗口接口 / Window connection unavailable')
        const value = await window.desktopSettings.windowPin()
        if (active) setPinned(value)
      } catch (error) { if (active) setPinError(String(error)) }
      finally { if (active) setPinBusy(false) }
    }
    void readPin()
    return () => { active = false }
  }, [])
  async function togglePin() {
    if (pinBusy) return
    setPinBusy(true)
    try {
      if (!window.desktopSettings) throw new Error('未连接桌面窗口接口 / Window connection unavailable')
      const current = pinned ?? await window.desktopSettings.windowPin()
      setPinned(await window.desktopSettings.windowPin(!current))
      setPinError(null)
    } catch (error) { setPinned(null); setPinError(String(error)) }
    finally { setPinBusy(false) }
  }
  const [hiddenAt, setHiddenAt] = useState<number | null>(() => isDesktopDocumentVisible() ? null : Date.now())
  const [nativeHidden, setNativeHidden] = useState(() => isHeadlessDesktop() || document.hidden)
  const visible = hiddenAt === null
  const usesTaskCards = page === 'overview' || page === 'task-cards'
  const taskCardActive = usesTaskCards && !paused && visible
  const taskCardData = useTaskCardCatalog(taskCardActive, taskCardRefresh)
  const frozenAt = pausedAt ?? hiddenAt
  const focusUpdates = useRef(false)
  useEffect(() => {
    const media = window.matchMedia('(max-width: 760px)')
    const change = () => {
      const focused = document.activeElement
      // Capture focus before the controlled layout hides either navigation surface.
      navigationFocus.current = focused instanceof HTMLElement ? focused : null
      setCompactNavigation(media.matches)
    }
    media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  }, [])
  useLayoutEffect(() => {
    const previous = navigationFocus.current
    if (!previous) return
    navigationFocus.current = null
    if (!navigation.current?.contains(previous) && !topbarTabs.current?.contains(previous) && previous !== sidebarToggle.current && previous !== navigationToggle.current && !previous.matches('.sidebar-resize-handle')) return
    const next = compactNavigation ? navigationToggle.current
      : sidebarCollapsedRef.current ? topbarTabs.current?.querySelector<HTMLButtonElement>('[aria-current="page"]') ?? sidebarToggle.current
      : navigation.current?.contains(previous) ? previous
      : navigation.current?.querySelector<HTMLButtonElement>('[aria-current="page"]')
    next?.focus({ preventScroll: true })
  }, [compactNavigation])
  useLayoutEffect(() => {
    const header = topbar.current, sidebar = navigation.current
    if (!header) return
    // Enlarged text can wrap chrome; align the drawer and popover to its actual bounds.
    const align = () => {
      const bounds = header.getBoundingClientRect()
      header.parentElement?.style.setProperty('--topbar-actual-height', `${bounds.height}px`)
      if (compactNavigation) sidebar?.style.setProperty('--navigation-top', `${bounds.bottom + 8}px`)
      else sidebar?.style.removeProperty('--navigation-top')
    }
    align()
    const observer = new ResizeObserver(align)
    observer.observe(header)
    return () => {
      observer.disconnect()
      header.parentElement?.style.removeProperty('--topbar-actual-height')
      sidebar?.style.removeProperty('--navigation-top')
    }
  }, [compactNavigation])

  function navigate(next: AppPage) {
    openTarget({ kind: 'page', page: next })
    if (navigation.current?.matches(':popover-open')) navigation.current.hidePopover()
  }
  function openTaskCard(id: string) {
    setTaskCardView(current => ({ ...current, selectedId: id }))
    setTaskCardReveal(id)
    navigate('task-cards')
  }
  useLayoutEffect(() => {
    if (!selectedPlugin || !marketSnapshot || installedPlugins.includes(selectedPlugin)) return
    setPage('plugins')
    setIntent(null)
    content.current?.querySelector<HTMLElement>('.page-heading h1')?.focus({ preventScroll: true })
  }, [selectedPlugin, marketSnapshot, installedPlugins, setPage])
  useEffect(() => {
    const api = window.monitor
    if (!api) return
    let active = true
    const receive = () => {
      void api.navigation().then(async request => {
        if (!active || !request) return
        if (request.sequence > receivedNavigation.current) {
          openTarget(parseNavigationTarget(request.target))
          receivedNavigation.current = request.sequence
        }
        await api.acknowledgeNavigation(request.sequence)
      }).catch(error => { if (active) setBridgeError(String(error)) })
    }
    const unsubscribe = api.onNavigation(receive)
    receive()
    return () => { active = false; unsubscribe() }
  }, [openTarget])
  useEffect(() => {
    if (paused || !visible) return
    const api = window.monitor
    if (!api) { setBridgeError('Desktop data connection unavailable / 未连接桌面数据接口'); return }
    let active = true
    const received = new Set<MonitorSection>()
    const onUpdate = (update: MonitorUpdate) => {
      if (!active || !isDesktopDocumentVisible() || (update.section === 'system' && systemInstalled !== true)) return
      received.add(update.section)
      setSnapshot(previous => ({ ...previous, [update.section]: update.state }))
      if (monitorSections.every(section => received.has(section))) setBridgeError(null)
    }
    const unsubscribe = api.subscribe(onUpdate)
    void api.snapshot().then(data => {
      if (!active || !isDesktopDocumentVisible()) return
      // Subscribe first; a slower initial read must not replace newer section events.
      setSnapshot(previous => Object.fromEntries(monitorSections.map(section => [section, section === 'system' && systemInstalled !== true ? initial.system : received.has(section) ? previous[section] : data[section]])) as MonitorSnapshot)
      setBridgeError(null)
    }).catch(error => { if (active) setBridgeError(String(error)) })
    return () => { active = false; unsubscribe() }
  }, [paused, visible, systemInstalled])
  useEffect(() => {
    if (systemInstalled === false) setSnapshot(previous => ({ ...previous, system: initial.system }))
  }, [systemInstalled])
  useEffect(() => {
    setAgentView(view => reconcileAgentView(view, snapshot.agents.data))
  }, [snapshot.agents.data, agentView.selectedId, agentView.identity])
  useEffect(() => {
    if (snapshot.agents.data) pruneTopologyMemory(topologyMemory, snapshot.agents.data.agents)
  }, [snapshot.agents.data, topologyMemory])
  useEffect(() => {
    setScheduleView(view => reconcileScheduleView(view, snapshot.schedules.data))
  }, [snapshot.schedules.data, scheduleView.selectedId, scheduleView.identity])
  useEffect(() => {
    const updateVisibility = () => {
      setHiddenAt(at => isDesktopDocumentVisible() ? null : at ?? Date.now())
      setNativeHidden(isHeadlessDesktop() || document.hidden)
    }
    document.addEventListener('visibilitychange', updateVisibility)
    return () => document.removeEventListener('visibilitychange', updateVisibility)
  }, [])
  useLayoutEffect(() => {
    if (page === 'settings' && focusUpdates.current) {
      focusUpdates.current = false
      const heading = content.current?.querySelector<HTMLElement>('#app-updates-title')
      heading?.focus({ preventScroll: true })
      heading?.scrollIntoView({ block: 'start' })
      return
    }
    if (intent || (page === 'task-cards' && taskCardReveal) || (page === 'sources' && sourceTarget && focusedSource.current !== sourceTarget)) return
    const element = content.current
    if (!element) return
    const saved = pageScroll.current[page]
    restoringScroll.current = true
    element.scrollTo({ top: saved.top, left: saved.left, behavior: 'instant' })
    const update = scheduleDesktopUpdate(() => { restoringScroll.current = false })
    return () => { update.cancel(); restoringScroll.current = false }
  }, [page, renderer.contributions.find(plugin => plugin.section === page)])
  useLayoutEffect(() => {
    if (page !== 'sources' || !sourceTarget || focusedSource.current === sourceTarget) return
    if (!snapshot[sourceTarget.section].data && plugins[sourceTarget.section]) return
    const requestedPlugin = monitorPlugins.find(plugin => plugin.section === sourceTarget.section)
    if (plugins[sourceTarget.section] && !renderer.contributions.some(plugin => plugin.section === sourceTarget.section) && requestedPlugin && !renderer.errors[requestedPlugin.id]) return
    const row = content.current?.querySelector<HTMLElement>(`[data-source-section="${sourceTarget.section}"] [data-source-id="${CSS.escape(sourceTarget.id)}"]`)
    const target = row ?? content.current?.querySelector<HTMLElement>('.source-navigation-note')
    if (!target) return
    focusedSource.current = sourceTarget
    target.scrollIntoView({ block: 'start' })
    target.focus({ preventScroll: true })
  }, [page, sourceTarget, snapshot, plugins, renderer.contributions, renderer.errors])

  async function refresh() {
    if (refreshing) return
    if (usesTaskCards) setTaskCardRefresh(value => value + 1)
    setRefreshing(true)
    if (page === 'schedules' && document.activeElement?.closest('.error-notice')) {
      content.current?.querySelector<HTMLInputElement>('.schedule-toolbar input')?.focus()
    }
    try {
      if (!window.monitor) throw new Error('未连接桌面数据接口 / Desktop data connection unavailable')
      await window.monitor.refresh()
      setBridgeError(null)
    }
    catch (error) { setBridgeError(String(error)) }
    finally { setRefreshing(false) }
  }
  const agents = snapshot.agents.data
  const schedules = snapshot.schedules.data

  const agentSourceError = agents?.sources.find(source => source.state === 'error')
  const agentError = plugins.agents ? snapshot.agents.error || (agentSourceError ? `${agentSourceError.label}: ${agentSourceError.detail}` : null) : null
  const scheduled = schedules?.jobs.filter(job => ['calendar', 'interval'].includes(job.kind))
  const sourceGroups = monitorPlugins.map(plugin => ({ id: plugin.section, title: t(...plugin.page.label), description: t(...plugin.description), sources: snapshot[plugin.section].data?.sources ?? [], state: snapshot[plugin.section], contribution: renderer.contributions.find(item => item.id === plugin.id) }))
  const issues = sourceGroups.reduce((count, group) => count + (plugins[group.id] ? group.sources.filter(source => source.state !== 'ok' && source.state !== 'empty' && source.state !== 'disabled').length + Number(Boolean(group.state.error)) : 0), 0)
  const currentPage = pages.find(item => item.id === page)!
  const section = monitorPlugins.find(plugin => plugin.page.id === page)?.section
  const sampling = section ? snapshot[section] : undefined
  const collectionDisabled = usesTaskCards ? false : section ? !plugins[section] : !Object.values(plugins).some(Boolean)
  const partiallyDisabled = !usesTaskCards && !section && Object.values(plugins).some(enabled => !enabled)
  const samplingError = bridgeError || (usesTaskCards ? taskCardData.error : !collectionDisabled ? section === 'agents' ? agentError : sampling?.error : null)
  const collecting = usesTaskCards ? taskCardData.loading : section ? plugins[section] && Boolean(sampling?.refreshing) : sourceGroups.some(group => plugins[group.id] && group.state.refreshing)
  const samplingDetail = section === 'system' && !systemInstalled ? systemInstalled === null ? t('正在读取插件状态。', 'Loading plugin status.') : t('请在“插件”中安装系统监控。', 'Install System monitor from Plugins.') : collectionDisabled ? t('请在数据来源中开启采集；上游任务不受影响。', 'Enable collection in Data sources; upstream tasks are unaffected.') : partiallyDisabled ? t('仅更新已开启的来源；停用来源保留旧快照。', 'Only enabled sources update; disabled sources retain old snapshots.') : section === 'agents'
    ? samplingError ? t('会话更新异常 · 可重试', 'Session update failed · Retry available') : t(`会话事件订阅 · ${collecting && !paused ? '连接中' : '持续更新'}`, `Session events · ${collecting && !paused ? 'Connecting' : 'Live'}`)
    : section
      ? t(`每 ${monitorPlugins.find(plugin => plugin.section === section)!.intervalMs / 1000} 秒 · ${collecting && !paused ? '采集中' : `最近成功 ${displayTime(sampling?.data?.collectedAt)}`}`, `Every ${monitorPlugins.find(plugin => plugin.section === section)!.intervalMs / 1000}s · ${collecting && !paused ? 'Collecting' : `Last success ${displayTime(sampling?.data?.collectedAt)}`}`)
      : usesTaskCards ? t('本机任务卡 · 每 5 秒读取', 'Local task cards · Read every 5s')
        : monitorPlugins.filter(plugin => plugins[plugin.section]).map(plugin => t(...plugin.label) + ' ' + plugin.intervalMs / 1000 + 's').join(' · ')
  const agentEvidenceCurrent = plugins.agents && !agentError && !bridgeError
  const agentMotion = !paused && visible && agentEvidenceCurrent
  const agentFrozenAt = plugins.agents ? frozenAt : frozenAt ?? (agents ? Date.parse(agents.collectedAt) : 0)
  const pluginContext: RendererContext = { snapshot, plugins, paused, visible, navigate, openTarget,
    agents: { data: agents, enabled: plugins.agents, error: agentError, pausedAt: agentFrozenAt, intent, onConsumed: consumeIntent, view: agentView, onViewChange: setAgentView, memory: topologyMemory, onSource: openTarget },
    schedules: { data: schedules, enabled: plugins.schedules, active: !paused && visible, error: samplingError ?? null, intent, onConsumed: consumeIntent, view: scheduleView, onViewChange: setScheduleView, memory: scheduleMemory, onSource: openTarget },
    events: { snapshot, enabled: plugins.events, active: !paused && visible, view: eventView, onViewChange: setEventView, onNavigate: openTarget }
  }
  const mainPages = pages.filter(item => item.id !== 'sources' && item.id !== 'settings' && (!marketplacePlugins.some(plugin => plugin.page.id === item.id) || installedPlugins.some(plugin => plugin.page.id === item.id)))
  const pageCounts: Partial<Record<AppPage, number>> = {
    ...(plugins.agents && agents && { agents: agents.agents.length }),
    ...(plugins.schedules && scheduled && { schedules: scheduled.length })
  }
  const sidebarLabel = sidebarCollapsed ? t('显示侧栏', 'Show sidebar') : t('隐藏侧栏', 'Hide sidebar')
  const liveLabel = paused ? t('显示已暂停', 'Display paused') : samplingError ? t('更新异常', 'Update failed') : collectionDisabled ? t('采集已停用', 'Collection disabled') : partiallyDisabled ? t('部分采集已停用', 'Some collection disabled') : t('实时显示已开启', 'Live display enabled')
  return <div className="app-shell" data-compact-navigation={compactNavigation} data-sidebar-collapsed={sidebarHidden} data-agent-collection={plugins.agents} data-agent-evidence={agentEvidenceCurrent ? 'current' : 'stale'} data-agent-motion={agentMotion ? 'running' : 'paused'} data-display-live={!paused && visible} data-motion-ready={!paused && visible && !nativeHidden}>
    <div className="window-drag" />
    {!compactNavigation && <button ref={sidebarToggle} type="button" className="sidebar-toggle" aria-controls="main-navigation" aria-expanded={!sidebarCollapsed}
      aria-label={sidebarLabel} title={`${sidebarLabel} (⌃⌘S)`} onClick={() => toggleSidebar()}>
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect className="sidebar-toggle-pane" x="2.5" y="3.5" width="4" height="9" rx="1" /><g fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.25" /><path d="M6.75 2.75v10.5" /></g></svg>
    </button>}
    <div className="titlebar-brand"><img className="titlebar-logo" src={titlebarLogo} width="14" height="14" alt="" draggable={false} /><span>OC Chan</span></div>
    <aside ref={navigation} id="main-navigation" className="sidebar" hidden={sidebarHidden} popover={compactNavigation ? 'auto' : undefined}>
      <nav aria-label={t('主导航', 'Main navigation')}>
        {pages.filter(item => item.id !== 'sources' && item.id !== 'settings' && item.id !== 'plugins' && !marketplacePlugins.some(plugin => plugin.page.id === item.id)).map(item => <button key={item.id} className={`nav-item ${page === item.id ? 'selected' : ''}`} onClick={() => navigate(item.id)} aria-current={page === item.id ? 'page' : undefined}><item.icon trigger="none" size={18} /><span>{item.label}</span>{item.id === 'agents' && plugins.agents && agents && <small>{agents.agents.length}</small>}{item.id === 'schedules' && plugins.schedules && scheduled && <small>{scheduled.length}</small>}</button>)}
        <PluginNavigation plugins={installedPlugins} page={page} navigate={navigate} loading={marketLoading} failed={marketSnapshot === null && Boolean(marketFailure)} />
      </nav>
      <div className="sidebar-bottom">
        <button className={`nav-item ${page === 'sources' ? 'selected' : ''}`} onClick={() => navigate('sources')} aria-current={page === 'sources' ? 'page' : undefined}><Database trigger="none" size={18} /><span>{t('数据来源', 'Data sources')}</span>{issues > 0 && <small className="warning-count">{issues}</small>}</button>
        <button className={`nav-item ${page === 'settings' ? 'selected' : ''}`} onClick={() => navigate('settings')} aria-current={page === 'settings' ? 'page' : undefined}><Settings trigger="none" size={18} /><span>{t('设置', 'Settings')}</span></button>
      </div>
    </aside>
    <SidebarResizeHandle inactive={compactNavigation || sidebarHidden} onCollapse={() => toggleSidebar(true)} />
    <div className="workspace"><header ref={topbar} className="topbar"><button ref={navigationToggle} className="navigation-toggle" popoverTarget="main-navigation" aria-label={t('主导航', 'Main navigation')} title={t('主导航', 'Main navigation')}><MenuIcon trigger="none" size={20} aria-hidden="true" /></button>
      {sidebarHidden ? <nav ref={topbarTabs} className="topbar-tabs" aria-label={t('主导航', 'Main navigation')}>{mainPages.map(item => <button key={item.id} type="button" className={page === item.id ? 'selected' : undefined} onClick={() => navigate(item.id)} aria-current={page === item.id ? 'page' : undefined} aria-label={pageCounts[item.id] === undefined ? item.label : `${item.label} (${pageCounts[item.id]})`} title={item.label}><item.icon trigger="none" size={16} aria-hidden="true" /><span>{item.label}</span>{pageCounts[item.id] !== undefined && <small aria-hidden="true">{pageCounts[item.id]}</small>}</button>)}</nav>
        : <div className="breadcrumb">{t('工作台', 'Workspace')}<ChevronRight trigger="none" size={14} />{selectedPlugin && <><span>{t('插件', 'Plugins')}</span><ChevronRight trigger="none" size={14} /></>}<span>{currentPage.label}</span></div>}
      <div className="topbar-end"><div className={`live-state ${paused || samplingError || collectionDisabled || partiallyDisabled ? 'paused' : ''}`} aria-label={liveLabel} title={liveLabel}><span className="status-dot" /><span className="live-state-label">{liveLabel}</span></div>
        <button type="button" className="topbar-icon" onClick={() => void refresh()} disabled={refreshing} aria-busy={refreshing} aria-label={t('全局刷新', 'Refresh all')} title={t('全局刷新', 'Refresh all')}><Sync trigger="none" size={16} aria-hidden="true" className={refreshing ? 'spinning' : ''} /></button>
        <button type="button" className={`topbar-icon${pinned ? ' selected' : ''}`} onClick={() => void togglePin()} disabled={pinBusy} aria-busy={pinBusy} aria-pressed={pinned ?? undefined} aria-label={t('窗口置顶', 'Always on top')} title={pinned ? t('取消窗口置顶', 'Turn off always on top') : t('窗口置顶', 'Always on top')}><Pin trigger="none" size={16} aria-hidden="true" /></button>
        {sidebarHidden && <>
          <button type="button" className={`topbar-icon${page === 'sources' ? ' selected' : ''}`} onClick={() => navigate('sources')} aria-current={page === 'sources' ? 'page' : undefined} aria-label={issues > 0 ? t(`数据来源，${issues} 个问题`, `Data sources, ${issues} issues`) : t('数据来源', 'Data sources')} title={t('数据来源', 'Data sources')}><Database trigger="none" size={16} aria-hidden="true" />{issues > 0 && <small className="warning-count" aria-hidden="true">{issues}</small>}</button>
          <button type="button" className={`topbar-icon${page === 'settings' ? ' selected' : ''}`} onClick={() => navigate('settings')} aria-current={page === 'settings' ? 'page' : undefined} aria-label={t('设置', 'Settings')} title={t('设置', 'Settings')}><Settings trigger="none" size={16} aria-hidden="true" /></button>
        </>}
      </div></header>
      <main ref={content} className="main-content" onScroll={event => {
        if (restoringScroll.current) return
        const saved = pageScroll.current[page]
        saved.top = event.currentTarget.scrollTop
        saved.left = event.currentTarget.scrollLeft
      }}><div className="page-heading"><div><h1 tabIndex={-1}>{currentPage.label}</h1><p>{currentPage.description}</p></div>{page !== 'settings' && page !== 'plugins' && <div className="page-actions">
        <div className={`sampling-status${paused || samplingError || collectionDisabled || partiallyDisabled ? ' is-paused' : ''}`} role="status" aria-live="off" title={section === 'agents' && plugins.agents ? t(`会话活动按事件推送；进程、资源与归属每 ${AGENT_DISCOVERY_INTERVAL_MS / 1000} 秒核对。最近进程采样 ${displayTime(agents?.collectedAt)}。没有新事件是正常状态。`, `Session activity is event-driven; processes, resources and ownership are checked every ${AGENT_DISCOVERY_INTERVAL_MS / 1000}s. Last process sample ${displayTime(agents?.collectedAt)}. No new events is normal.`) : undefined}>
          <span><Sync trigger="none" size={14} aria-hidden="true" className={collecting && !paused ? 'spinning' : ''} />{paused ? t('显示已暂停', 'Display paused') : samplingError ? t('更新异常', 'Update failed') : collectionDisabled ? t('采集已停用', 'Collection disabled') : partiallyDisabled ? t('部分采集已停用', 'Some collection disabled') : section === 'agents' ? t('会话事件订阅', 'Session events') : t('自动更新', 'Auto-update')}</span>
          <small>{samplingDetail}</small>
        </div>
        <button className="button secondary" onClick={() => setPausedAt(value => value === null ? Date.now() : null)} aria-pressed={paused}>{paused ? <Play trigger="none" size={15} /> : <Pause trigger="none" size={15} />}{paused ? t('继续显示', 'Resume display') : t('暂停显示', 'Pause display')}</button>
      </div>}</div>
      {pinError && <p className="error-notice" role="alert">{t('无法确认窗口置顶状态', 'Could not confirm window level')} · {pinError}</p>}
      <CollectorError error={bridgeError} onRetry={() => void refresh()} />
      <GeometrySaveErrors />
      {page === 'plugins' ? <MarketplaceView view={marketView} onViewChange={setMarketView} /> : page === 'settings' ? <SettingsView onOpenMarketplace={() => navigate('plugins')} sources={sourceGroups.flatMap<SourceStatus>(group => group.id === 'events'
        ? group.sources.filter(source => source.id === 'hermes-events')
        : [{ id: `collection:${group.id}`, label: t(`${group.title}采集`, `${group.title} collection`),
          state: !plugins[group.id] ? 'disabled' : group.state.error ? 'error' : group.state.lastSuccessAt ? 'ok' : 'unsupported',
          detail: t('整个采集分区持续失败或恢复时通知。', 'Notify when this collection section remains unavailable or recovers.') }, ...group.sources])} /> : <>
      <UpdateNotice onOpen={() => { focusUpdates.current = true; navigate('settings') }} />
      {paused && <div className="pause-note"><Pause trigger="none" size={14} />{t('当前显示已冻结；已开启的来源继续采集。点击“继续”查看最新状态。', 'The display is frozen; enabled sources keep collecting. Resume to see the latest state.')}</div>}
      {(section || page === 'overview') && sourceGroups.filter(group => group.id === (section ?? 'agents') && (plugins[group.id] || group.contribution)).map(group => <CollectionStatus key={group.id} enabled={plugins[group.id]} collectedAt={group.state.data?.collectedAt} label={group.title} />)}
      {(page === 'overview' || page === 'agents') && <CollectorError error={agentError} onRetry={() => void refresh()} />}
      {sourceGroups.filter(group => group.id !== 'agents' && section === group.id && plugins[group.id]).map(group => <CollectorError key={group.id} error={group.state.error} onRetry={() => void refresh()} />)}
      {Object.entries(renderer.errors).filter(([id]) => page !== 'overview' || id === 'agents').map(([id, error]) => <CollectorError key={id} error={error} onRetry={renderer.retry} />)}
      {page === 'overview' && <ProjectBoard data={taskCardData} active={taskCardActive} agents={agents} agentCurrent={agentEvidenceCurrent && !paused && visible}
        view={boardView} onViewChange={setBoardView} onOpenAgent={agent => openTarget(agentTarget(agent))} onOpenAgents={() => navigate('agents')}
        onOpenCard={openTaskCard} onOpenCards={() => navigate('task-cards')} />}
      {section && (section === 'system' && systemInstalled !== true ? <div className="panel"><SystemPluginNotice onOpen={() => navigate('plugins')} /></div> : <PluginPage contribution={renderer.contributions.find(plugin => plugin.section === section)} enabled={plugins[section]} error={renderer.errors[monitorPlugins.find(plugin => plugin.section === section)!.id]} context={pluginContext} retry={renderer.retry} />)}
      {page === 'task-cards' && <TaskCardsView active={taskCardActive} data={taskCardData} view={taskCardView} onViewChange={setTaskCardView} revealId={taskCardReveal} onRevealed={clearTaskCardReveal} />}
      {page === 'sources' && <><div className="source-intro"><Server trigger="none" size={20} /><p>{t('仅查询本机，不连接云端账号。未授权或未公开的数据不会推算为零；采集失败时会保留上次成功数据并提示。', 'Local queries only, without cloud accounts. Unavailable data is never counted as zero. Failed collection preserves the last successful data and shows an error.')}</p></div>
        {sourceTarget && <p className="footnote source-navigation-note" tabIndex={-1}>{sourceGroups.find(group => group.id === sourceTarget.section)?.sources.some(source => source.id === sourceTarget.id) ? t('已定位指定数据来源。', 'The requested source is selected.') : t('指定来源已不在当前快照中。', 'The requested source is no longer in the current snapshot.')} <button className="text-button" onClick={() => { setSourceTarget(null); navigation.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus() }}>{t('关闭定位', 'Dismiss selection')}</button></p>}
        <SourcePanels groups={sourceGroups} live={!paused && visible} /></>}
      </>}
      <footer className="page-footer"><span>OC Chan</span><span>{page !== 'overview' && <PluginSlot contributions={renderer.contributions} slot="Footer" context={pluginContext} />}{paused ? t(' · 显示已暂停', ' · Display paused') : ''}</span></footer>
      </main>
    </div>
  </div>
}
