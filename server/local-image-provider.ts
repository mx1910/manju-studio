import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { crc32, deflate } from 'node:zlib'
import type { ImageProvider } from './image-provider.ts'

const compress = promisify(deflate)
export const localImageModelId = 'placeholder'
const aspects = ['9:16', '16:9', '1:1'] as const
type Aspect = typeof aspects[number]
type Color = readonly [number, number, number]
type LocalTask = { requestId: string; aspect: Aspect; seed?: number }

const dimensions: Record<Aspect, readonly [number, number]> = {
  '9:16': [540, 960], '16:9': [960, 540], '1:1': [640, 640],
}
const palettes: readonly { background: Color; panel: Color; line: Color; accent: Color }[] = [
  { background: [19, 28, 44], panel: [30, 43, 64], line: [60, 79, 108], accent: [142, 192, 250] },
  { background: [45, 24, 34], panel: [62, 33, 46], line: [112, 69, 87], accent: [251, 163, 185] },
  { background: [16, 40, 39], panel: [28, 55, 52], line: [58, 94, 85], accent: [145, 224, 198] },
]
const demoGlyphs = [
  ['1110', '1001', '1001', '1001', '1110'],
  ['1111', '1000', '1110', '1000', '1111'],
  ['10001', '11011', '10101', '10001', '10001'],
  ['0110', '1001', '1001', '1001', '0110'],
]
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const localLocator = /^local-image-v1\.([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.(9:16|16:9|1:1)\.(none|0|[1-9][0-9]{0,9})$/u

function decodeTaskId(taskId: string): LocalTask {
  const parts = localLocator.exec(taskId)
  const seed = parts?.[3] === 'none' ? undefined : Number(parts?.[3])
  if (!parts || (seed !== undefined && (!Number.isSafeInteger(seed) || seed > 0xffff_ffff))) {
    throw new Error('Invalid local image task.')
  }
  return { requestId: parts[1], aspect: parts[2] as Aspect, seed }
}

function pngChunk(type: 'IHDR' | 'IDAT' | 'IEND', data: Buffer) {
  const result = Buffer.allocUnsafe(data.length + 12)
  result.writeUInt32BE(data.length, 0)
  result.write(type, 4, 4, 'ascii')
  data.copy(result, 8)
  result.writeUInt32BE(crc32(result.subarray(4, data.length + 8)), data.length + 8)
  return result
}

export async function encodeLocalRgbPng(width: number, height: number, pixels: Buffer, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted()
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const data = await compress(pixels)
  signal.throwIfAborted()
  return Buffer.concat([pngSignature, pngChunk('IHDR', header), pngChunk('IDAT', data), pngChunk('IEND', Buffer.alloc(0))])
}

async function renderPlaceholder({ requestId, aspect, seed }: LocalTask, signal: AbortSignal): Promise<Buffer> {
  const [width, height] = dimensions[aspect]
  const stride = width * 3 + 1
  const pixels = Buffer.alloc(stride * height)
  const variation = createHash('sha256').update(seed === undefined ? requestId : String(seed)).digest()
  const { background, panel, line, accent } = palettes[variation[0] % palettes.length]
  const unit = Math.floor(Math.min(width, height) / 40)
  const left = unit * 3
  const top = unit * 3
  const insideWidth = width - 2 * left
  const insideHeight = height - 2 * top

  function paint(x: number, y: number, w: number, h: number, color: Color) {
    const rgb = Buffer.from(color)
    for (let row = y; row < y + h; row += 1) {
      const start = row * stride + 1 + x * 3
      pixels.fill(rgb, start, start + w * 3)
    }
  }

  paint(0, 0, width, height, background)
  paint(left, top, insideWidth, insideHeight, line)
  paint(left + 2, top + 2, insideWidth - 4, insideHeight - 4, panel)
  for (let x = left + 2 * unit; x < width - left - 2 * unit; x += 3 * unit) {
    paint(x, top + unit, unit, Math.floor(unit / 2), line)
    paint(x, height - top - unit, unit, Math.floor(unit / 2), line)
  }

  const centerX = Math.floor(width / 2)
  const centerY = Math.floor(height / 2)
  const letterPixels = Math.floor(unit * 0.8)
  const labelWidth = demoGlyphs.reduce((total, glyph) => total + glyph[0].length + 1, -1) * letterPixels
  let letterX = centerX - Math.floor(labelWidth / 2)
  const letterY = centerY - Math.floor(5 * letterPixels / 2)
  paint(letterX - 2 * unit, letterY - 2 * unit, labelWidth + 4 * unit, 5 * letterPixels + 4 * unit, background)
  for (const glyph of demoGlyphs) {
    glyph.forEach((row, rowIndex) => {
      for (let column = 0; column < row.length; column += 1) {
        if (row[column] === '1') paint(letterX + column * letterPixels, letterY + rowIndex * letterPixels, letterPixels, letterPixels, accent)
      }
    })
    letterX += (glyph[0].length + 1) * letterPixels
  }
  const barLength = unit * (5 + (variation[1] % 7))
  paint(centerX - Math.floor(barLength / 2), letterY + 8 * letterPixels + unit, barLength, Math.floor(unit / 3), accent)

  return encodeLocalRgbPng(width, height, pixels, signal)
}

export const localImageProvider: ImageProvider = {
  id: 'local',
  name: '本地预览',
  models: [{
    id: localImageModelId,
    name: '占位图（不渲染参考素材）',
    aspects,
    supportsSeed: true,
    referenceMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
    // References stay in the manifest for traceability. This model does not read their bytes.
    maxReferences: Number.MAX_SAFE_INTEGER,
    maxReferenceBytes: Number.MAX_SAFE_INTEGER,
    estimateUnits: () => 0,
  }],
  async submit({ requestId, modelId: requestedModel, manifest }, signal) {
    signal.throwIfAborted()
    if (requestedModel !== localImageModelId || manifest.generation?.kind !== 'image') throw new Error('Invalid local image request.')
    const { aspect, seed } = manifest.generation.parameters
    const taskId = `local-image-v1.${requestId}.${aspect}.${seed ?? 'none'}`
    decodeTaskId(taskId)
    return { taskId }
  },
  async status(taskId, signal) {
    signal.throwIfAborted()
    decodeTaskId(taskId)
    return { state: 'succeeded', resultId: taskId, actualUnits: 0 }
  },
  async result(taskId, resultId, signal) {
    signal.throwIfAborted()
    if (resultId !== taskId) throw new Error('Invalid local image result.')
    return { mime: 'image/png', bytes: await renderPlaceholder(decodeTaskId(taskId), signal) }
  },
}
