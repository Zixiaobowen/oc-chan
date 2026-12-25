import './layout.css'
import { useState } from 'react'
import { time } from '../../../renderer/src/components'
import { useI18n } from '../../../renderer/src/i18n'
import type { RendererContext, RendererContribution } from '../../../renderer/src/plugins/types'
import SystemView from './SystemView'
import { MetricSection } from './TrayMetrics'
import SystemSources from './SystemSources'

// Module state belongs to this renderer window and survives page unmounts.
let rememberedProcessOrder: 'cpu' | 'memory' = 'cpu'
function Page({ snapshot, plugins, navigate }: RendererContext) {
  const [processOrder, setProcessOrder] = useState(rememberedProcessOrder)
  return <SystemView data={snapshot.system.data} enabled={plugins.system} processOrder={processOrder} onProcessOrderChange={order => { rememberedProcessOrder = order; setProcessOrder(order) }} onOpenMarketplace={() => navigate('plugins')} />
}
function Footer({ snapshot, plugins }: RendererContext) {
  const { t } = useI18n()
  const system = snapshot.system.data
  return <>{system ? `${system.hostname} · Darwin ${system.osVersion}` : plugins.system ? t('正在连接本机', 'Connecting to this Mac') : t('系统采集已停用', 'System collection disabled')}</>
}
function TrayHeading({ snapshot }: RendererContext) {
  const { t } = useI18n()
  return <p title={snapshot.system.data?.hostname}>{snapshot.system.data?.hostname || t('此 Mac', 'This Mac')}</p>
}
function TrayFooter({ snapshot, plugins }: RendererContext) {
  const { t, language } = useI18n()
  return <p className="tray-sample">{t('最近系统采样', 'Last system sample')} {snapshot.system.data ? time(snapshot.system.data.collectedAt, language) : plugins.system ? t('等待采样', 'Waiting for samples') : t('尚无采样', 'No sample')}</p>
}
const contribution: RendererContribution = {
  id: 'system', section: 'system', Page, Footer, TrayHeading, TrayFooter, Source: SystemSources,
  tray: ([['cpu', ['CPU', 'CPU']], ['memory', ['内存', 'Memory']], ['disk', ['磁盘', 'Disk']], ['network', ['网络', 'Network']]] as const).map(([panel, label]) => ({
    id: panel, label, sections: ['system'], Component: ({ snapshot, plugins }) => <MetricSection data={snapshot.system.data} panel={panel} enabled={plugins.system} />
  }))
}
export default contribution
