// 验证续接判断逻辑：该续的续、不该续的放行
const work = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/dsh-connect-tabbit'
const { continuationReason, continuationPrompt, MAX_CONTINUATIONS } = await import('file:///' + work + '/lib/continuation.js')

let pass = 0, fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? '  ' + detail : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`) }
}

const r = (text, opts = {}) => continuationReason({
  text, toolCalls: opts.toolCalls ?? 0, continuations: opts.n ?? 0, hasPendingTools: opts.pending ?? false,
})

console.log('=== 应该续接（只有承诺）===')
check('中文「接下来我会写入」', r('好的，接下来我会写入文件。') === 'promise_only', r('好的，接下来我会写入文件。'))
check('中文「现在创建」', r('现在创建配置文件。') === 'promise_only')
check('中文「下一步执行」', r('下一步执行构建命令。') === 'promise_only')
check('英文 "I will write"', r('Sure. I will write the file now.') === 'promise_only')
check('英文 "Let me create"', r('Let me create that function.') === 'promise_only')
check('英文 "Writing..."', r('Writing the config...') === 'promise_only')
check('待办未完成强制续', r('正在处理中', { pending: true }) === 'pending_tasks')

console.log('\n=== 不该续接（已完成 / 需输入 / 无承诺）===')
check('明确完成', r('已完成，文件写好了。') === undefined)
check('英文 done', r('Done. The file is created.') === undefined)
check('需要用户输入', r('请确认要写入哪个目录。') === undefined)
check('英文确认', r('Please confirm the target path.') === undefined)
check('可选建议', r('如果想继续，可以进一步优化。') === undefined)
check('空回复', r('') === undefined)
check('普通回答', r('递归是一种自己调用自己的方法。') === undefined)
check('状态查询', r('当前配置有三项。') === undefined)

console.log('\n=== 边界 ===')
check('有工具调用时不续', r('接下来我会写入', { toolCalls: 1 }) === undefined)
check('到达上限不续', r('接下来我会写入', { n: MAX_CONTINUATIONS }) === undefined)
check('上限前可以续', r('接下来我会写入', { n: MAX_CONTINUATIONS - 1 }) === 'promise_only')

console.log('\n=== 续接提示 ===')
const p1 = continuationPrompt('promise_only', '接下来我会写入 a.py', 1)
check('包含引用原文', p1.includes('接下来我会写入 a.py'))
check('要求真实调用', p1.includes('dsh_function_call'))
check('标注次数', p1.includes('1 of at most'))
const p2 = continuationPrompt('pending_tasks', 'ok', 2)
check('待办版措辞', p2.includes('todo list'))

console.log(`\n=== 结果: ${pass} PASS / ${fail} FAIL ===`)
process.exit(fail === 0 ? 0 : 1)
