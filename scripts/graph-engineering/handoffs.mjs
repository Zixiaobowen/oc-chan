import { pathToFileURL } from 'node:url'

const stateNames = {
  pending: '待验收', verified: '已验证', failed: '未通过', stale: '快照过期', archived: '已归档', error: '读取失败',
  passed: '已通过', incomplete: '证据不完整',
}
const nextNames = {
  archived: '已归档', 'implementation-running': '实施中', 'recover-implementation': '恢复实施记录', impact: '刷新影响分析',
  clarify: '澄清需求', implement: '实施', 'review-implementation': '检查实施结果', fix: '修正失败项',
  'define-acceptance': '补充验收条件', 'link-implementation': '关联源码', verify: '运行检查', record: '补充回执',
  resolve: '关闭已复验故障', done: '已完成',
}

const escape = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character])
const fileLink = (filename, label) => `<a href="${escape(pathToFileURL(filename).href)}">${escape(label)}</a>`
const stateLabel = status => `<span class="state ${escape(status)}">${escape(stateNames[status] ?? status)}</span>`

function evidenceRow(item) {
  const artifacts = item.artifacts.map(artifact => `<li>${artifact.available ? fileLink(artifact.path, artifact.path) : `${escape(artifact.path)} <strong>文件缺失</strong>`}</li>`).join('')
  return `<li class="receipt">${fileLink(item.file, `${item.check} · 回执 ${item.seq}`)} ${stateLabel(item.status)}
    <span class="muted">${item.current ? '当前回执' : '历史回执'} · <time datetime="${escape(item.observedAt)}">${escape(item.observedAt)}</time></span>
    ${artifacts ? `<ul class="artifacts">${artifacts}</ul>` : ''}</li>`
}

function taskRow(item) {
  const next = item.next === 'impact' && item.plan === null ? '生成计划' : nextNames[item.next] ?? '检查读取错误'
  const criteria = item.criteria?.map(criterion => {
    const checks = criterion.checks.map(check => `<li><code>${escape(check.id)}</code> ${stateLabel(check.status)}
      ${check.evidence === null ? '<span class="muted">缺当前回执</span>' : `<span class="muted">回执 ${check.evidence}</span>`}
      ${check.missingFacts.length ? `<span class="muted">缺字段 ${escape(check.missingFacts.join('、'))}</span>` : ''}
      ${check.mismatches.length ? `<span class="muted">条件不符 ${escape(check.mismatches.map(mismatch => mismatch.key).join('、'))}</span>` : ''}</li>`).join('')
    return `<li><strong>${escape(criterion.id)}</strong> ${stateLabel(criterion.status)}
      ${criterion.implementation ? '' : '<span class="muted">缺源码关联</span>'}
      ${checks ? `<ul>${checks}</ul>` : '<p class="muted">缺检查</p>'}</li>`
  }).join('')
  const evidence = item.evidence?.length ? `<h3>回执</h3><ul class="receipts">${item.evidence.map(evidenceRow).join('')}</ul>` : ''
  return `<details id="${escape(item.task)}" class="task">
    <summary><span class="task-name">${escape(item.task)}</span>${stateLabel(item.status)}<span class="next">${escape(next)}</span></summary>
    <div class="body">
      <p class="metadata">需求版 ${item.revision} · ${item.planFile ? fileLink(item.planFile, `计划 ${item.plan}`) : '尚无计划'}${item.questionCount ? ` · ${item.questionCount} 项待澄清` : ''}${item.gapCount ? ` · ${item.gapCount} 个来源缺口` : ''}</p>
      <p class="worktree muted">${escape(item.worktree)}</p>
      ${item.error ? `<p role="alert">${escape(item.error.message)}</p>` : `<h3>验收条件</h3>${criteria ? `<ul class="criteria">${criteria}</ul>` : '<p>尚未定义验收条件。</p>'}${evidence}`}
    </div>
  </details>`
}

export function renderHandoffs({ total, generatedAt, tasks }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>OC Chan 工程图交接</title>
<style>
  :root { color-scheme: light dark; --text: #18273b; --muted: #516379; --bg: #f4f7fb; --surface: #fff; --rule: #dbe3ed; --link: #225d9a; --pass: #137359; --fail: #a12d36; --wait: #825500; }
  @media (prefers-color-scheme: dark) { :root { --text: #e1eaf6; --muted: #a4b5cb; --bg: #121a26; --surface: #192434; --rule: #34435a; --link: #9bcaff; --pass: #81dfb9; --fail: #ffacb0; --wait: #f3c775; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 1rem/1.55 system-ui, sans-serif; }
  main { max-width: 70rem; margin: auto; padding: clamp(1rem, 4vw, 3rem); }
  h1 { margin: 0 0 .4rem; font-size: clamp(1.35rem, 3vw, 1.85rem); letter-spacing: -.025em; }
  header { margin-bottom: 1.15rem; }
  p { margin: .3rem 0; }
  .muted, .next { color: var(--muted); }
  .task { background: var(--surface); border: 1px solid var(--rule); border-radius: .6rem; margin-bottom: .5rem; overflow-wrap: anywhere; }
  summary { cursor: pointer; padding: .65rem 1rem; }
  summary::marker { color: var(--link); }
  summary .state, summary .next, li .state { margin-inline-start: .55em; }
  .task-name { font-weight: 650; }
  .state { white-space: nowrap; font-size: .875em; }
  .verified, .passed { color: var(--pass); }
  .failed, .error { color: var(--fail); }
  .stale, .incomplete { color: var(--wait); }
  .body { border-top: 1px solid var(--rule); padding: .75rem 1rem 1rem; }
  h3 { margin: .9rem 0 .3rem; font-size: 1rem; }
  ul { padding-inline-start: 1.4em; margin: .25rem 0; }
  .criteria > li + li, .receipt + .receipt { margin-top: .45rem; }
  .worktree, .artifacts, .metadata { font-size: .875em; }
  a { color: var(--link); text-underline-offset: .2em; }
  :focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
</style>
</head>
<body><main>
<header><h1>工程图任务交接</h1><p class="muted">${total} 项任务 · <time datetime="${escape(generatedAt)}">${escape(generatedAt)}</time></p></header>
${tasks.length ? tasks.map(taskRow).join('\n') : '<p>暂无任务。</p>'}
</main></body>
</html>
`
}
