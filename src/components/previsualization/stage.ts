type Vector = readonly [x: number, y: number, z: number]
type ScreenPoint = { x: number; y: number; depth: number }

export type StageView = 'stage' | 'camera'
export type StageActor = { name: string; x: number; z: number; color: string }
export type StageCamera = { angle: number; height: number; distance: number; focalLength: number }

type Surface = { corners: Vector[]; color: string; shade: number }
type Project = (point: Vector) => ScreenPoint | undefined

const subtract = (a: Vector, b: Vector): Vector => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]

function unit(vector: Vector): Vector {
  const length = Math.hypot(...vector)
  return [vector[0] / length, vector[1] / length, vector[2] / length]
}

function projection(eye: Vector, target: Vector, focalLength: number, width: number, height: number): Project {
  const forward = unit(subtract(target, eye))
  const right = unit(cross(forward, [0, 1, 0]))
  const up = cross(right, forward)
  const focalPixels = width * focalLength / 36

  return (point) => {
    const relative = subtract(point, eye)
    const depth = dot(relative, forward)
    if (depth < 0.25) return undefined
    return {
      x: width / 2 + focalPixels * dot(relative, right) / depth,
      y: height / 2 - focalPixels * dot(relative, up) / depth,
      depth,
    }
  }
}

function stageOverview(eye: Vector, width: number, height: number): Project {
  const overviewEye: Vector = [9, 9, 14]
  const overviewTarget: Vector = [0, 0, 1]
  const focalLength = 35
  const project = projection(overviewEye, overviewTarget, focalLength, width, height)
  const cameraBounds: Vector[] = [[eye[0], eye[1] + 0.48, eye[2]], [eye[0], 0, eye[2]]]
  const scale = cameraBounds.reduce((factor, point) => {
    const projected = project(point)
    return projected ? Math.max(
      factor,
      Math.abs(projected.x - width / 2) / (width / 2 - 55),
      Math.abs(projected.y - height / 2) / (height / 2 - 30),
    ) : factor
  }, 1)

  return scale === 1 ? project : projection(overviewEye, overviewTarget, focalLength / scale, width, height)
}

function box(center: Vector, size: Vector, color: string): Surface[] {
  const [left, bottom, back] = center.map((axis, index) => axis - size[index] / 2)
  const [right, top, front] = center.map((axis, index) => axis + size[index] / 2)
  const corners: Vector[] = [
    [left, bottom, back], [right, bottom, back], [right, top, back], [left, top, back],
    [left, bottom, front], [right, bottom, front], [right, top, front], [left, top, front],
  ]

  const faces = [
    { indices: [0, 1, 2, 3], shade: 0.24 }, { indices: [4, 5, 6, 7], shade: 0 },
    { indices: [0, 4, 7, 3], shade: 0.14 }, { indices: [1, 5, 6, 2], shade: 0.32 },
    { indices: [3, 7, 6, 2], shade: -0.21 }, { indices: [0, 4, 5, 1], shade: 0.46 },
  ]
  return faces.map(({ indices, shade }) => ({ corners: indices.map((index) => corners[index]), color, shade }))
}

function actorSurfaces({ x, z, color }: StageActor): Surface[] {
  return [
    ...box([x, 1.18, z], [0.51, 0.65, 0.32], color),
    ...box([x, 1.73, z], [0.31, 0.35, 0.31], color),
    ...box([x - 0.18, 0.45, z], [0.18, 0.9, 0.24], color),
    ...box([x + 0.18, 0.45, z], [0.18, 0.9, 0.24], color),
    ...box([x - 0.35, 1.1, z], [0.16, 0.56, 0.23], color),
    ...box([x + 0.35, 1.1, z], [0.16, 0.56, 0.23], color),
  ]
}

function line(context: CanvasRenderingContext2D, project: Project, start: Vector, end: Vector) {
  const from = project(start)
  const to = project(end)
  if (!from || !to) return
  context.beginPath()
  context.moveTo(from.x, from.y)
  context.lineTo(to.x, to.y)
  context.stroke()
}

export function drawStage(
  canvas: HTMLCanvasElement,
  view: StageView,
  camera: StageCamera,
  actors: StageActor[],
  selectedActor: number,
) {
  const context = canvas.getContext('2d')
  if (!context) return
  const { width, height } = canvas
  const angle = camera.angle * Math.PI / 180
  const eye: Vector = [Math.sin(angle) * camera.distance, camera.height, Math.cos(angle) * camera.distance]
  const target: Vector = [0, 0.9, 0]
  const isStageView = view === 'stage'
  const project = isStageView
    ? stageOverview(eye, width, height)
    : projection(eye, target, camera.focalLength, width, height)

  const backdrop = context.createLinearGradient(0, 0, 0, height)
  backdrop.addColorStop(0, '#171327')
  backdrop.addColorStop(1, '#0d101a')
  context.fillStyle = backdrop
  context.fillRect(0, 0, width, height)

  for (let step = -5; step <= 5; step++) {
    context.strokeStyle = step === 0 ? '#675889' : '#352d4b'
    line(context, project, [step, 0, -5], [step, 0, 5])
    line(context, project, [-5, 0, step], [5, 0, step])
  }

  actors.forEach(({ x, z, color }, index) => {
    const perimeter = Array.from({ length: 24 }, (_, side): Vector => [
      x + 0.53 * Math.cos(side * Math.PI / 12), 0.015, z + 0.53 * Math.sin(side * Math.PI / 12),
    ])
    context.strokeStyle = color
    context.globalAlpha = index === selectedActor ? 0.9 : 0.35
    context.lineWidth = index === selectedActor ? 2 : 1
    perimeter.forEach((point, side) => line(context, project, point, perimeter[(side + 1) % perimeter.length]))
  })
  context.lineWidth = 1
  context.globalAlpha = 1

  const surfaces = actors.flatMap(actorSurfaces)
  surfaces.push(...box([0.4, 0.38, -2.5], [2.2, 0.76, 1.3], '#54566f'))

  if (isStageView) {
    context.strokeStyle = '#9b93bb'
    context.setLineDash([5, 5])
    line(context, project, eye, target)
    line(context, project, eye, [eye[0], 0, eye[2]])
    context.setLineDash([])
    surfaces.push(...box(eye, [0.37, 0.27, 0.42], '#85c9d0'))
  }

  const visible = surfaces.flatMap(({ corners, color, shade }) => {
    const points = corners.map(project).filter((point) => point !== undefined)
    if (points.length !== corners.length) return []
    const depth = points.reduce((sum, point) => sum + point.depth, 0) / points.length
    return [{ points, color, shade, depth }]
  }).sort((a, b) => b.depth - a.depth)

  for (const { points, color, shade } of visible) {
    context.beginPath()
    context.moveTo(points[0].x, points[0].y)
    for (const point of points.slice(1)) context.lineTo(point.x, point.y)
    context.closePath()
    context.fillStyle = color
    context.fill()
    context.fillStyle = shade < 0 ? '#ffffff' : '#131323'
    context.globalAlpha = Math.abs(shade)
    context.fill()
    context.globalAlpha = 1
    context.strokeStyle = '#161321'
    context.stroke()
  }

  if (isStageView) {
    const labels = actors.map(({ x, z, color, name }) => ({ point: project([x, 2.26, z]), color, name }))
    labels.push({ point: project([eye[0], eye[1] + 0.48, eye[2]]), color: '#9cdbe2', name: '摄影机' })
    context.font = '600 15px "Microsoft YaHei UI", sans-serif'
    context.textAlign = 'center'
    for (const { point, color, name } of labels) {
      if (!point) continue
      context.fillStyle = color
      context.fillText(name, point.x, point.y)
    }
  } else {
    context.strokeStyle = '#e0d8fa48'
    context.setLineDash([4, 5])
    context.beginPath()
    for (const division of [1 / 3, 2 / 3]) {
      context.moveTo(width * division, 0)
      context.lineTo(width * division, height)
      context.moveTo(0, height * division)
      context.lineTo(width, height * division)
    }
    context.stroke()
    context.setLineDash([])
  }
}
