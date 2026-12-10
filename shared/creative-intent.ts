import { z } from 'zod'

const text = z.string().trim().max(600).refine(value => !/[\0\uD800-\uDFFF]/u.test(value))
const required = text.refine(Boolean)
const names = z.array(z.string().trim().min(1).max(80)).max(40)
const notes = z.array(required).max(24)

export const creativeIntentSchema = z.strictObject({
  goal: required,
  situation: text,
  intendedAction: required,
  openingState: text,
  closingState: text,
  characters: names,
  sceneFixtures: names,
  props: names,
  preserve: notes,
  allowedChanges: notes,
  evidence: z.array(z.string().trim().min(1).max(240)).min(1).max(5),
})

export type CreativeIntent = z.infer<typeof creativeIntentSchema>
