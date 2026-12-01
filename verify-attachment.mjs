// 实测文档附件上传链路：presign → PUT → complete
const work = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/dsh-connect-tabbit'
const { resolveTabbitCredential } = await import('file:///' + work + '/lib/auth.js')
const { createRoom } = await import('file:///' + work + '/lib/protocol.js')
const { uploadDocument } = await import('file:///' + work + '/lib/attachment.js')

const cred = await resolveTabbitCredential('cn')
console.log('凭据:', cred.source, '| region:', cred.region)

const room = await createRoom(cred)
console.log('房间:', room)

// 造一段足够长的正文（模拟超 18K 的请求）
const longText = ('这是一段用于测试附件上传的占位文本。'.repeat(200) + '\n').repeat(8)
console.log(`正文长度: ${longText.length} 字符 (${(longText.length/1024).toFixed(1)}K)`)

const t0 = Date.now()
try {
  const fileId = await uploadDocument(cred, room, longText, undefined)
  console.log(`\n上传成功 (${Date.now() - t0}ms)`)
  console.log(`file_id: ${fileId}`)
  console.log(`\n=== 判定 ===`)
  console.log(`附件上传: YES ✓`)
} catch (error) {
  console.log(`\n上传失败 (${Date.now() - t0}ms)`)
  console.log(`  错误: ${error.message}`)
  if (error.status) console.log(`  HTTP: ${error.status}`)
  if (error.detail) console.log(`  detail: ${error.detail}`)
  console.log(`\n=== 判定 ===`)
  console.log(`附件上传: NO ✗（但 adapter 会退回截断，不影响对话）`)
  process.exitCode = 1
}
