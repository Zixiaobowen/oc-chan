import type { RendererContext, RendererContribution } from '../types'
import { useI18n } from '../../i18n'
import { Sources, CollectionStatus } from '../../components'
import { agentTarget, scheduleTarget } from '../../../../shared/navigation'
import AgentsView from '../../AgentsView'
import ArrowUpRight from 'kubai-icons-react/icons/arrow-up-right'
function Page(context: RendererContext) { return context.agents ? <AgentsView {...context.agents} /> : null }
function Tray({ snapshot, plugins, openTarget: openMain }: RendererContext) {
 const { t } = useI18n()
 const settings = { plugins }
 const agents = snapshot.agents.data
 const jobs = snapshot.schedules.data?.jobs.filter(job => job.kind === 'calendar' || job.kind === 'interval')
 return <>        <CollectionStatus enabled={settings.plugins.agents} collectedAt={agents?.collectedAt} label={t('Agent', 'Agents')} />
        <CollectionStatus enabled={settings.plugins.schedules} collectedAt={snapshot.schedules.data?.collectedAt} label={t('定时任务', 'Schedules')} />
        <dl className="tray-counts"><div><dt>{t('主 Agent', 'Main agents')}{!settings.plugins.agents && <small>{t('采集已停用', 'Collection disabled')}</small>}</dt><dd>{settings.plugins.agents ? agents?.agents.filter(agent => agent.kind === 'main').length ?? '—' : '—'}</dd></div><div><dt>{t('活动子代理', 'Active subagents')}</dt><dd title={t('仅显示已确认的活动数量；不可见时保留未知。', 'Only confirmed activity counts are shown; unavailable counts remain unknown.')}>{settings.plugins.agents ? agents?.activeSubagentCount ?? '—' : '—'}</dd></div><div><dt>{t('定时任务', 'Schedules')}{!settings.plugins.schedules && <small>{t('采集已停用', 'Collection disabled')}</small>}</dt><dd>{settings.plugins.schedules ? jobs?.length ?? '—' : '—'}</dd></div></dl>
        <details className="tray-object-list"><summary>{t('查看 Agent 与任务', 'View agents and tasks')}</summary>
          {agents?.agents.slice(0, 5).map(agent => <button key={agent.id} className="text-button" title={agent.summary || agent.name} onClick={() => void openMain(agentTarget(agent))}>{agent.summary || agent.name}<ArrowUpRight trigger="none" size={14} aria-hidden="true" /></button>)}
          {jobs?.slice(0, 5).map(job => <button key={job.id} className="text-button" title={job.name} onClick={() => void openMain(scheduleTarget(job))}>{job.name}<ArrowUpRight trigger="none" size={14} aria-hidden="true" /></button>)}
          <button className="text-button" onClick={() => void openMain({ kind: 'page', page: 'agents' })}>{t('全部 Agent', 'All agents')}</button>
          <button className="text-button" onClick={() => void openMain({ kind: 'page', page: 'schedules' })}>{t('全部任务', 'All tasks')}</button>
        </details></>
}
const contribution: RendererContribution = { id: 'agents', section: 'agents', retainWhenDisabled: true, Page, Source: Sources,
 tray: [{ id: 'overview', label: ['Agent 与任务', 'Agents & schedules'], sections: ['agents', 'schedules'], Component: Tray }] }
export default contribution
