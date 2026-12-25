import type { RendererContext, RendererContribution } from '../types'
import { Sources } from '../../components'
import SchedulesView from '../../SchedulesView'
function Page(context: RendererContext) { return context.schedules ? <SchedulesView {...context.schedules} /> : null }
const contribution: RendererContribution = { id: 'schedules', section: 'schedules', retainWhenDisabled: true, Page, Source: Sources }
export default contribution
