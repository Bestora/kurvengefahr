import { beforeAll, describe, expect, it } from 'vitest'
import { Layer } from 'konva/lib/Layer.js'
import { Group } from 'konva/lib/Group.js'
import { Rect } from 'konva/lib/shapes/Rect.js'
import { Line } from 'konva/lib/shapes/Line.js'
import { Circle } from 'konva/lib/shapes/Circle.js'
import { Transformer } from 'konva/lib/shapes/Transformer.js'
import { Util, Transform as KonvaTransform } from 'konva/lib/Util.js'
import type Konva from 'konva'
import { distSqPointToSegment, geometricLayerIntersection, pointInPolygon } from './hitTest'

let getImageDataCalls = 0

beforeAll(() => {
  // Stub Konva canvas creation for Node so no native `canvas` package is needed, and assert that
  // geometric hit-testing never calls `getImageData` (immune to Brave/privacy canvas farbling).
  Util.createCanvasElement = () =>
    ({
      width: 800,
      height: 600,
      style: {},
      getContext: () => ({
        save() {},
        restore() {},
        transform() {},
        setTransform() {},
        scale() {},
        translate() {},
        clearRect() {},
        beginPath() {},
        closePath() {},
        rect() {},
        arc() {},
        moveTo() {},
        lineTo() {},
        fill() {},
        stroke() {},
        setLineDash() {},
        getImageData() {
          getImageDataCalls++
          return { data: new Uint8ClampedArray(4) }
        },
      }),
    }) as unknown as HTMLCanvasElement
})

function makeStageStub() {
  return {
    nodeType: 'Stage',
    _id: 999999,
    getStage() {
      return this
    },
    getParent() {
      return null
    },
    isCached() {
      return false
    },
    getAbsoluteOpacity() {
      return 1
    },
    getAbsoluteTransform() {
      return new KonvaTransform()
    },
    isListening() {
      return true
    },
    isVisible() {
      return true
    },
    _isListening() {
      return true
    },
    _isVisible() {
      return true
    },
    content: { style: {} },
  }
}

describe('geometric hit-testing primitives', () => {
  it('computes point-to-segment distance accurately', () => {
    expect(distSqPointToSegment(5, 3, 0, 0, 10, 0)).toBeCloseTo(9, 6)
    expect(distSqPointToSegment(-4, 3, 0, 0, 10, 0)).toBeCloseTo(25, 6)
    expect(distSqPointToSegment(14, 3, 0, 0, 10, 0)).toBeCloseTo(25, 6)
  })

  it('evaluates pointInPolygon for convex and concave polygons', () => {
    const sq = [0, 0, 10, 0, 10, 10, 0, 10]
    expect(pointInPolygon(5, 5, sq)).toBe(true)
    expect(pointInPolygon(-1, 5, sq)).toBe(false)
    expect(pointInPolygon(11, 5, sq)).toBe(false)
  })
})

describe('geometricLayerIntersection', () => {
  it('hits element strokes only within hitStrokeWidth and never from far outside bounds', () => {
    getImageDataCalls = 0
    const stage = makeStageStub()
    // Zoom = 4 px/mm, pan = (50, 30)
    const layer = new Layer({ x: 50, y: 30, scaleX: 4, scaleY: 4 })
    ;(layer as unknown as { parent: unknown }).parent = stage

    const bed = new Rect({ name: 'bed', x: 0, y: 0, width: 200, height: 200, fill: '#ffffff' })
    layer.add(bed)

    // Element at page (20, 20) with BoxBounds (listening: false) and one horizontal stroke (10..50, 30)
    const elGroup = new Group({ id: 'img1', x: 20, y: 20, draggable: true })
    const bounds = new Rect({ x: 0, y: 0, width: 60, height: 60, listening: false })
    const inkGroup = new Group({ scaleX: 1, scaleY: 1 })
    const stroke = new Line({
      name: 'ink',
      points: [10, 30, 50, 30],
      stroke: '#000',
      strokeWidth: 1.6,
      strokeScaleEnabled: false,
      hitStrokeWidth: 12,
    })
    inkGroup.add(stroke)
    elGroup.add(bounds, inkGroup)
    layer.add(elGroup)

    // Helper: page mm -> stage px
    const px = (xMm: number, yMm: number) => ({ x: 50 + xMm * 4, y: 30 + yMm * 4 })

    // On the stroke: page (50, 50) -> hits ink
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(50, 50))).toBe(stroke)
    // 5 screen px below stroke (within half of 12px hitStrokeWidth) -> hits ink
    const onStroke = px(50, 50)
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, { x: onStroke.x, y: onStroke.y + 5 })).toBe(stroke)
    // 10 screen px below stroke (outside 6px half-width) -> hits bed, NOT ink
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, { x: onStroke.x, y: onStroke.y + 10 })).toBe(bed)
    // Far outside image bounds: page (150, 150) -> hits bed
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(150, 150))).toBe(bed)

    // Move the element to (100, 80): old position must hit bed, new position must hit ink
    elGroup.setAttrs({ x: 100, y: 80 })
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(50, 50))).toBe(bed)
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(130, 110))).toBe(stroke)

    expect(getImageDataCalls).toBe(0)
  })

  it('selects unselected regions strictly on their outline and passes interior clicks through to the image', () => {
    getImageDataCalls = 0
    const stage = makeStageStub()
    const layer = new Layer({ x: 20, y: 10, scaleX: 3, scaleY: 3 })
    ;(layer as unknown as { parent: unknown }).parent = stage

    const bed = new Rect({ name: 'bed', x: 0, y: 0, width: 200, height: 200, fill: '#ffffff' })
    const elGroup = new Group({ id: 'img1', x: 50, y: 40, draggable: true })
    const ink = new Line({
      name: 'ink',
      points: [10, 30, 50, 30],
      stroke: '#000',
      strokeWidth: 1.2,
      strokeScaleEnabled: false,
      hitStrokeWidth: 12,
    })
    elGroup.add(ink)

    // Unselected region covering page (60..100, 50..90)
    const pts = [60, 50, 100, 50, 100, 90, 60, 90]
    const fill = new Line({ name: 'r-fill', points: pts, closed: true, fill: 'rgba(0,0,255,0.1)', listening: false })
    const border = new Line({
      name: 'r-border',
      points: pts,
      closed: true,
      fillEnabled: false,
      stroke: '#2563eb',
      strokeWidth: 1.4,
      strokeScaleEnabled: false,
      hitStrokeWidth: 16,
      listening: true,
    })
    layer.add(bed, elGroup, fill, border)

    const px = (xMm: number, yMm: number) => ({ x: 20 + xMm * 3, y: 10 + yMm * 3 })

    // On the top outline (80, 50) -> hits border
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(80, 50))).toBe(border)
    // On the closing left outline (60, 70), even overlapping the ink stroke -> hits border (on top)
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(60, 70))).toBe(border)
    // Interior of unselected region over ink stroke (80, 70) -> skips border, hits ink!
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(80, 70))).toBe(ink)
    // Interior of unselected region away from ink (80, 80) -> skips border, hits bed!
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(80, 80))).toBe(bed)

    expect(getImageDataCalls).toBe(0)
  })

  it('hits selected region body, custom hitRadius handles, and Transformer anchors accurately', () => {
    getImageDataCalls = 0
    const stage = makeStageStub()
    const layer = new Layer({ x: 0, y: 0, scaleX: 2, scaleY: 2 })
    ;(layer as unknown as { parent: unknown }).parent = stage

    const bed = new Rect({ name: 'bed', x: 0, y: 0, width: 200, height: 200, fill: '#ffffff' })
    const elGroup = new Group({ id: 'img1', x: 40, y: 40 })
    elGroup.add(new Rect({ x: 0, y: 0, width: 80, height: 60, listening: false }))

    // Selected region anchored at page (50, 50), size 40×30 mm
    const body = new Line({
      name: 'r-sel',
      x: 50,
      y: 50,
      points: [0, 0, 40, 0, 40, 30, 0, 30],
      closed: true,
      fill: 'rgba(37,99,235,0.18)',
      stroke: '#2563eb',
      strokeWidth: 2,
      strokeScaleEnabled: false,
      draggable: true,
    })
    const handle = new Circle({
      name: 'r-tl',
      x: 50,
      y: 50,
      radius: 2.25,
      hitRadius: 4.5, // 9 screen px at scale 2
      fill: '#fff',
      stroke: '#2563eb',
      draggable: true,
    })
    const tr = new Transformer({ padding: 6, anchorSize: 10 })
    layer.add(bed, elGroup, body, handle, tr)

    // With Transformer empty, clicking corner hits handle (even 7 screen px away, within 9px hitRadius)
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, { x: 100 + 7, y: 100 })).toBe(handle)
    // Clicking center of selected region hits body
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, { x: 140, y: 130 })).toBe(body)
    // Clicking outside hits bed
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, { x: 10, y: 10 })).toBe(bed)

    // Attach Transformer to elGroup: interior does NOT hit `.back`, top-left anchor hits `.top-left`
    tr.nodes([elGroup])
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, { x: 140, y: 130 })).toBe(body)
    // elGroup is at page (40..120, 40..100) -> screen (80..240, 80..200), top-left anchor offset by padding 6 -> (74, 74)
    const hitAnchor = geometricLayerIntersection(layer as unknown as Konva.Layer, { x: 74, y: 74 })
    expect(hitAnchor?.hasName('top-left')).toBe(true)

    expect(getImageDataCalls).toBe(0)
  })

  it('selects an image anywhere inside its BoxBounds when selectByArea is enabled while keeping region outlines on top', () => {
    getImageDataCalls = 0
    const stage = makeStageStub()
    const layer = new Layer({ x: 0, y: 0, scaleX: 2, scaleY: 2 })
    ;(layer as unknown as { parent: unknown }).parent = stage

    const bed = new Rect({ name: 'bed', x: 0, y: 0, width: 200, height: 200, fill: '#ffffff' })
    const elGroup = new Group({ id: 'img1', x: 30, y: 20, draggable: true })
    // Invisible BoxBounds with listening=true (selectByArea enabled) and NO strokes at all
    const bounds = new Rect({ name: 'box-bounds', x: 0, y: 0, width: 60, height: 40, listening: true })
    elGroup.add(bounds)

    const border = new Line({
      name: 'r-border',
      points: [40, 30, 80, 30, 80, 50, 40, 50],
      closed: true,
      fillEnabled: false,
      stroke: '#2563eb',
      strokeWidth: 1.4,
      strokeScaleEnabled: false,
      hitStrokeWidth: 16,
      listening: true,
    })
    layer.add(bed, elGroup, border)

    const px = (xMm: number, yMm: number) => ({ x: xMm * 2, y: yMm * 2 })
    // Empty area inside image bounds (page 35, 25) -> hits BoxBounds
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(35, 25))).toBe(bounds)
    // Interior of unselected region (page 60, 40) -> passes through border and hits BoxBounds
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(60, 40))).toBe(bounds)
    // Directly on unselected region outline (page 60, 30) -> region border wins over BoxBounds
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(60, 30))).toBe(border)
    // Outside image bounds (page 100, 70) -> hits bed
    expect(geometricLayerIntersection(layer as unknown as Konva.Layer, px(100, 70))).toBe(bed)

    expect(getImageDataCalls).toBe(0)
  })
})
