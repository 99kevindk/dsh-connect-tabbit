#!/usr/bin/env node
/**
 * 从 icon.svg 的几何语义生成 180×180 PNG 图标。
 *
 * 为什么不用 SVG→PNG 转换器：本机没有 ImageMagick / rsvg / sharp，
 * 浏览器截图又在等字体时超时。而这张图形状很简单（两个互锁圆环），
 * 直接用像素数学画出来最可靠，也不引入任何依赖。
 *
 * 几何与 icon.svg 保持一致：
 *   - 后环圆心 (14.5,14.5) 半径 6.5，线宽 3
 *   - 前环圆心 (21.5,21.5) 半径 6.5，线宽 3
 *   映射到 180×180 时按 36 viewBox 等比放大 5 倍，再居中留边。
 */
import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'

const SIZE = 180
const OUT = process.argv[2] ?? 'assets/icon-180.png'

/* ---------- 颜色 ---------- */

const BG_START = [0x1b, 0x12, 0x09]
const BG_END = [0x2c, 0x1b, 0x0c]
const RING_BACK = [0xc9, 0x4a, 0x0f]   // 后环：偏深橙
const RING_FRONT = [0xff, 0x8a, 0x3d]  // 前环：偏亮橙

/* ---------- 几何 ---------- */

// viewBox 是 36×36，图标内容大致占 10..26（16 单位）。放大到占 180 的 78%。
const SCALE = SIZE * 0.78 / 16
const CX = SIZE / 2
const CY = SIZE / 2
// SVG 里两环圆心中心约 (18,18)，映射到画布中心
const toPx = (v) => (v - 18) * SCALE + CX

const RING_R = 6.5 * SCALE
const RING_W = 3 * SCALE
const HALF_W = RING_W / 2

const BACK = { x: toPx(14.5), y: toPx(14.5) }
const FRONT = { x: toPx(21.5), y: toPx(21.5) }

/* ---------- 绘制 ---------- */

const pixels = Buffer.alloc(SIZE * SIZE * 4)

/** 抗锯齿：返回 0..1 的覆盖度。 */
function coverage(distance, inner, outer) {
  if (distance <= inner || distance >= outer) return 0
  const fade = 1.2
  const nearInner = Math.min(1, (distance - inner) / fade)
  const nearOuter = Math.min(1, (outer - distance) / fade)
  return Math.max(0, Math.min(nearInner, nearOuter))
}

/** 把颜色按 alpha 混到像素上。 */
function blend(x, y, color, alpha) {
  if (alpha <= 0) return
  const at = (y * SIZE + x) * 4
  const a = Math.min(1, alpha)
  pixels[at] = Math.round(pixels[at] * (1 - a) + color[0] * a)
  pixels[at + 1] = Math.round(pixels[at + 1] * (1 - a) + color[1] * a)
  pixels[at + 2] = Math.round(pixels[at + 2] * (1 - a) + color[2] * a)
  pixels[at + 3] = 255
}

// 背景渐变
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const t = (x + y) / (2 * SIZE)
    blend(x, y, [
      Math.round(BG_START[0] + (BG_END[0] - BG_START[0]) * t),
      Math.round(BG_START[1] + (BG_END[1] - BG_START[1]) * t),
      Math.round(BG_START[2] + (BG_END[2] - BG_START[2]) * t),
    ], 1)
  }
}

// 两环
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const px = x + 0.5
    const py = y + 0.5
    const dB = Math.hypot(px - BACK.x, py - BACK.y)
    const dF = Math.hypot(px - FRONT.x, py - FRONT.y)

    // 后环
    blend(x, y, RING_BACK, coverage(dB, RING_R - HALF_W, RING_R + HALF_W))
    // 前环压在上面（SVG 里前环绘制在后环之上）
    blend(x, y, RING_FRONT, coverage(dF, RING_R - HALF_W, RING_R + HALF_W))
  }
}

/* ---------- PNG 编码 ---------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const body = Buffer.concat([typeBuf, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

// IHDR: 宽、高、位深 8、颜色类型 6（RGBA）、其余 0
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8
ihdr[9] = 6
ihdr[10] = 0
ihdr[11] = 0
ihdr[12] = 0

// 扫描线：每行前面加一个 filter byte（0 = None）
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1))
for (let y = 0; y < SIZE; y++) {
  const rowStart = y * (SIZE * 4 + 1)
  raw[rowStart] = 0
  pixels.copy(raw, rowStart + 1, y * SIZE * 4, (y + 1) * SIZE * 4)
}

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
])

writeFileSync(OUT, png)
console.log(`写入 ${OUT}：${png.length} 字节，${SIZE}×${SIZE}`)
console.log('PNG 魔数:', png.subarray(0, 8).toString('hex'))
