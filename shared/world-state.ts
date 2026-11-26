import type { ScriptVersion, StoryEvent, WorldState } from './domain.ts'

export function deriveSceneWorldState(version: ScriptVersion, sceneId: string, events: StoryEvent[]): {
  throughSequence: number | null
  appliedSequences: number[]
  state: WorldState
} {
  const sceneOrder = new Map(version.scenes.map(({ id }, index) => [id, index]))
  const target = sceneOrder.get(sceneId)
  if (target === undefined) throw new RangeError('The scene does not belong to the script version.')

  const applicable = events.flatMap((event) => {
    const index = sceneOrder.get(event.sceneId)
    return event.scriptVersionId === version.id && index !== undefined && index <= target ? [{ event, index }] : []
  }).sort((left, right) => left.index - right.index || left.event.sequence - right.event.sequence)

  const costumes = new Map<string, WorldState['costumes'][string]>()
  const propHolders = new Map<string, WorldState['propHolders'][string]>()
  const positions = new Map<string, WorldState['positions'][string]>()
  const environments = new Map<string, WorldState['environments'][string]>()
  const notes: WorldState['notes'] = []
  const appliedSequences: number[] = []

  // A later addition to an earlier scene still precedes changes in later scenes.
  for (const { event } of applicable) {
    const { subjectAssetId, sequence } = event
    switch (event.kind) {
      case 'costume':
        costumes.set(subjectAssetId, { ...event.change })
        break
      case 'prop_holder':
        propHolders.set(subjectAssetId, event.change.holderCharacterId)
        break
      case 'position':
        positions.set(subjectAssetId, { ...event.change })
        break
      case 'environment':
        environments.set(subjectAssetId, event.change.description)
        break
      case 'note':
        notes.push({ assetId: subjectAssetId, text: event.change.text, sequence })
        break
    }
    appliedSequences.push(sequence)
  }

  return {
    throughSequence: appliedSequences.at(-1) ?? null,
    appliedSequences,
    state: {
      costumes: Object.fromEntries(costumes),
      propHolders: Object.fromEntries(propHolders),
      positions: Object.fromEntries(positions),
      environments: Object.fromEntries(environments),
      notes,
    },
  }
}
