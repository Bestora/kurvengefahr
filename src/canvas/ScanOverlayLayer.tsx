// Workplace preview overlays for camera scan mode:
//   • ScanImageLayer — draws the stitched scan canvas underneath vector elements at its page-mm bounds.
//   • ScanAreaLayer  — draws a dashed preview rectangle for the configured scan area while in Scan mode.
import { useEffect, useRef } from 'react'
import { Image as KonvaImage, Rect } from 'react-konva'
import type Konva from 'konva'
import { useCameraRig } from '../store/cameraRig'
import { useDoc } from '../store/document'
import { useRegistration } from '../store/registration'

export function ScanImageLayer() {
  const hpgl = useDoc((s) => s.profile.kind === 'hpgl')
  const scanImage = useRegistration((s) => s.scanImage)
  const imgRef = useRef<Konva.Image | null>(null)

  // The canvas buffer is updated in-place per tile for speed — poke Konva's layer on each bump.
  useEffect(() => {
    imgRef.current?.getLayer()?.batchDraw()
  }, [scanImage?.version, scanImage?.canvas])

  if (!hpgl || !scanImage) return null
  return (
    <KonvaImage
      ref={imgRef}
      image={scanImage.canvas}
      x={scanImage.x}
      y={scanImage.y}
      width={scanImage.width}
      height={scanImage.height}
      listening={false}
    />
  )
}

export function ScanAreaLayer({ pxPerMm }: { pxPerMm: number }) {
  const hpgl = useDoc((s) => s.profile.kind === 'hpgl')
  const scanMode = useCameraRig((s) => s.mode === 'scan')
  const area = useCameraRig((s) => s.scanArea)
  if (!hpgl || !scanMode || area.width <= 0 || area.height <= 0) return null

  return (
    <Rect
      x={area.x}
      y={area.y}
      width={area.width}
      height={area.height}
      fill="rgba(59,130,246,0.06)"
      stroke="#3b82f6"
      strokeWidth={1.2 / pxPerMm}
      dash={[6 / pxPerMm, 4 / pxPerMm]}
      listening={false}
    />
  )
}
