import { promisify } from 'node:util'
import { crc32, inflate } from 'node:zlib'
import type { ImageEditRegion } from '../shared/domain.ts'
import { encodeLocalRgbPng } from './local-image-provider.ts'

const decompress = promisify(inflate)
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const maxDimension = 1280
const maxBytes = 5 * 1024 * 1024

function readLocalPng(bytes: Buffer) {
  if (bytes.length < 45 || bytes.length > maxBytes || !bytes.subarray(0, 8).equals(signature)) {
    throw new Error('Invalid local PNG.')
  }
  let offset = signature.length
  let width = 0
  let height = 0
  const data: Buffer[] = []
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const end = offset + 8 + length
    if (end + 4 > bytes.length
      || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) throw new Error('Invalid local PNG chunk.')

    const name = bytes.toString('ascii', offset + 4, offset + 8)
    const content = bytes.subarray(offset + 8, end)
    if (offset === signature.length) {
      if (name !== 'IHDR' || length !== 13 || content[8] !== 8 || content[9] !== 2
        || content[10] !== 0 || content[11] !== 0 || content[12] !== 0) throw new Error('Unsupported local PNG.')
      width = content.readUInt32BE(0)
      height = content.readUInt32BE(4)
      if (width < 1 || height < 1 || width > maxDimension || height > maxDimension) throw new Error('Invalid local PNG dimensions.')
    } else if (name === 'IDAT') {
      data.push(content)
    } else if (name === 'IEND' && length === 0 && data.length && end + 4 === bytes.length) {
      return { width, height, compressed: Buffer.concat(data) }
    } else {
      throw new Error('Unsupported local PNG chunk.')
    }
    offset = end + 4
  }
  throw new Error('Incomplete local PNG.')
}

export async function renderLocalImageRegion(bytes: Buffer, region: ImageEditRegion, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted()
  const { x, y, width: regionWidth, height: regionHeight } = region
  if (![x, y, regionWidth, regionHeight].every(Number.isInteger) || x < 0 || y < 0
    || regionWidth < 1 || regionHeight < 1 || x + regionWidth > 100 || y + regionHeight > 100) {
    throw new Error('Invalid local image region.')
  }
  const { width, height, compressed } = readLocalPng(bytes)
  const stride = width * 3 + 1
  const pixelBytes = stride * height
  const pixels = await decompress(compressed, { maxOutputLength: pixelBytes })
  signal.throwIfAborted()
  if (pixels.length !== pixelBytes) throw new Error('Invalid local PNG pixel data.')
  for (let row = 0; row < height; row += 1) {
    if (pixels[row * stride] !== 0) throw new Error('Unsupported local PNG filter.')
  }

  const left = Math.floor(width * x / 100)
  const top = Math.floor(height * y / 100)
  const right = Math.ceil(width * (x + regionWidth) / 100)
  const bottom = Math.ceil(height * (y + regionHeight) / 100)
  for (let row = top; row < bottom; row += 1) {
    for (let column = left; column < right; column += 1) {
      const offset = row * stride + column * 3 + 1
      const stripe = (column + row) % 14 < 5
      pixels[offset] = (pixels[offset] + (stripe ? 246 : 128)) >>> 1
      pixels[offset + 1] = (pixels[offset + 1] + (stripe ? 198 : 108)) >>> 1
      pixels[offset + 2] = (pixels[offset + 2] + 234) >>> 1
    }
  }
  return encodeLocalRgbPng(width, height, pixels, signal)
}
