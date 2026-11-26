import { parentPort, workerData } from 'node:worker_threads'
import JSZip from 'jszip'
import mammoth from 'mammoth'
import yauzl from 'yauzl'

const MAX_ENTRIES = 512
const MAX_XML_PART_BYTES = 2 * 1024 * 1024
const MAX_XML_BYTES = 8 * 1024 * 1024

async function readText(content: Buffer) {
  const zip = await yauzl.fromBufferPromise(content, { strictFileNames: true, validateEntrySizes: true })
  if (zip.entryCount > MAX_ENTRIES) throw new Error('Too many DOCX parts')

  // Mammoth sees only validated XML and relationships, with no embedded media to inflate.
  const safeArchive = new JSZip()
  const paths = new Set<string>()
  let remaining = MAX_XML_BYTES
  try {
    for await (const entry of zip.eachEntry()) {
      const key = entry.fileName.toLowerCase()
      if (entry.isEncrypted() || paths.has(key) || key.includes('\0')) throw new Error('Invalid DOCX part')
      paths.add(key)
      if (!/\.(xml|rels)$/u.test(key)) continue
      if (entry.uncompressedSize > MAX_XML_PART_BYTES || entry.uncompressedSize > remaining) {
        throw new Error('DOCX text exceeds the extraction budget')
      }
      const chunks: Buffer[] = []
      const stream = await zip.openReadStreamPromise(entry)
      for await (const chunk of stream) {
        remaining -= chunk.length
        if (remaining < 0) throw new Error('DOCX text exceeds the extraction budget')
        chunks.push(chunk)
      }
      safeArchive.file(entry.fileName, Buffer.concat(chunks), { createFolders: false })
    }
  } finally {
    zip.close()
  }

  if (!safeArchive.file('[Content_Types].xml')) throw new Error('Missing DOCX content types')
  const buffer = await safeArchive.generateAsync({ type: 'nodebuffer', compression: 'STORE' })
  // The raw-text API disables external file access by default.
  return (await mammoth.extractRawText({ buffer })).value
}

try {
  parentPort?.postMessage(await readText(Buffer.from(workerData)))
} catch {
  parentPort?.postMessage(null)
}
