// Physical size of a PNG from its pHYs chunk, so a print file (e.g. a 360 dpi sheet) imports at
// true size instead of the generic 100 mm.

/** Below this the pHYs is a screen default (72/96/144 dpi), not a print size: ignore it. */
const MIN_PRINT_DPI = 150

/** Width/height in mm from IHDR + pHYs (unit = metre), or null if absent or screen resolution. */
export function pngSizeMm(bytes: Uint8Array): { widthMm: number; heightMm: number } | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (bytes.length < 33 || sig.some((b, i) => bytes[i] !== b)) return null
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = v.getUint32(16)
  const height = v.getUint32(20)
  // pHYs must precede IDAT
  for (let o = 8; o + 12 <= bytes.length; ) {
    const len = v.getUint32(o)
    const type = String.fromCharCode(bytes[o + 4], bytes[o + 5], bytes[o + 6], bytes[o + 7])
    if (type === 'IDAT' || type === 'IEND') return null
    if (type === 'pHYs' && len === 9 && o + 17 <= bytes.length) {
      const ppmX = v.getUint32(o + 8)
      const ppmY = v.getUint32(o + 12)
      if (bytes[o + 16] !== 1 || !ppmX || !ppmY) return null
      if (Math.min(ppmX, ppmY) * 0.0254 < MIN_PRINT_DPI) return null
      return { widthMm: (width / ppmX) * 1000, heightMm: (height / ppmY) * 1000 }
    }
    o += 12 + len
  }
  return null
}
