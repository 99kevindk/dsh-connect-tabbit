/**
 * 长上下文的文档附件上传。
 *
 * Tabbit 的输入框硬上限是 20,000 字符（`2e4`）。DSH 的真实请求经常超过它：
 * 完整 system prompt（6–13K）+ 工具声明（95 个工具可达 100K+）+ 历史。
 *
 * 早期做法是**截断**——从最旧的历史开始丢。这会让模型看不到原始目标，长任务
 * 直接崩掉。更正确的做法是走官方自己的附件流程：把完整上下文当作一个文档
 * 附件上传，正文只保留当前请求与协议说明。
 *
 * 官方流程（从网页端脚本读出来的）：
 *
 *   1. `POST /proxy/v0/cos/presigned-upload-url`  → 拿预签名地址
 *      （`file_category: document`、文件名、MIME、字节数）
 *   2. `PUT <预签名地址>`                          → 上传文件内容
 *      **注意：这一步不能带 Tabbit 的 cookie**，签名 URL 自带授权
 *   3. `POST /api/v0/cos/complete-upload`         → 登记 `file_id`
 *   4. 聊天时引用 `{type:'file', metadata:{file_id}}`
 *
 * 代价要说清：附件会作为该账号在 Tabbit 中的会话资料保留，和网页上传文件
 * 行为相同。这是把内容交给上游，遵循其保留与隐私策略。
 *
 * @module dsh-connect-tabbit/attachment
 */

import { TABBIT_EDITIONS, editionOrigin } from './auth.js'
import { TabbitUpstreamError } from './protocol.js'

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36'

function authHeaders(cred, extra = {}) {
  // 用凭据自带的版本选择源：国内版与国内域名、国际版与国际域名。
  // 写死国内域名会让国际版账号的上传全部打到错误的主机上。
  const origin = editionOrigin(cred.region ?? 'cn')
  return {
    accept: 'application/json',
    'accept-language': 'zh-CN,zh;q=0.9',
    'content-type': 'application/json',
    cookie: `token=${cred.token}; user_id=${cred.userId}; managed=tab_browser`,
    origin,
    referer: `${origin}/newtab`,
    'user-agent': USER_AGENT,
    ...extra,
  }
}

/**
 * 把一段文本作为文档附件上传，返回 `file_id`。
 *
 * @param cred - 凭据（含 region，用于选对源）。
 * @param roomId - 目标房间（登记时要带上会话 ID）。
 * @param text - 完整上下文正文。
 * @param signal - 取消信号。
 * @returns `file_id` 字符串。
 */
export async function uploadDocument(cred, roomId, text, signal) {
  const origin = editionOrigin(cred.region ?? 'cn')
  const bytes = new TextEncoder().encode(text)
  const fileName = `dsh-context-${Date.now()}.txt`

  // 1. 申请预签名地址
  //
  // 字段名是**逐个实测**出来的：上游对 `file_name` 报缺 `original_filename`，
  // 补上后又报缺 `content_type`。所以这里同时给 `mime_type` 与 `content_type`：
  // 前者是上传请求用的，后者是这个预签名接口自己校验的。
  // 多给一个字段不会有害，少给一个直接 422。
  const presignResponse = await fetch(`${origin}/proxy/v0/cos/presigned-upload-url`, {
    method: 'POST',
    headers: authHeaders(cred),
    body: JSON.stringify({
      file_category: 'document',
      original_filename: fileName,
      mime_type: 'text/plain',
      content_type: 'text/plain',
      file_size: bytes.byteLength,
    }),
    signal,
  })
  if (!presignResponse.ok) {
    throw new TabbitUpstreamError(
      `Tabbit refused to prepare an upload (HTTP ${presignResponse.status})`,
      presignResponse.status,
      (await presignResponse.text()).slice(0, 200),
    )
  }
  const presign = await presignResponse.json()
  const uploadUrl = presign.upload_url ?? presign.url
  const fileId = presign.file_id ?? presign.fileId
  if (typeof uploadUrl !== 'string' || uploadUrl.length === 0) {
    throw new TabbitUpstreamError('Tabbit returned no upload URL')
  }

  // 2. 上传内容。**不带 cookie**：签名 URL 自带授权，带 cookie 反而可能被拒。
  const putResponse = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': 'text/plain', 'user-agent': USER_AGENT },
    body: bytes,
    signal,
  })
  if (!putResponse.ok) {
    throw new TabbitUpstreamError(
      `Upload failed (HTTP ${putResponse.status})`,
      putResponse.status,
      (await putResponse.text().catch(() => '')).slice(0, 200),
    )
  }

  // 3. 登记
  if (typeof fileId === 'string' && fileId.length > 0) {
    const completeResponse = await fetch(`${origin}/api/v0/cos/complete-upload`, {
      method: 'POST',
      headers: authHeaders(cred),
      body: JSON.stringify({ file_id: fileId, session_id: roomId }),
      signal,
    })
    if (!completeResponse.ok) {
      throw new TabbitUpstreamError(
        `Tabbit could not register the upload (HTTP ${completeResponse.status})`,
        completeResponse.status,
      )
    }
    return fileId
  }

  // 有些版本在 presign 响应里就直接给了 file_id；没有时用文件名兜底。
  const fallback = presign.key ?? presign.object_key
  if (typeof fallback === 'string' && fallback.length > 0) return fallback
  throw new TabbitUpstreamError('Tabbit returned no file id after upload')
}
