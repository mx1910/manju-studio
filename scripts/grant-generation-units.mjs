import { z } from 'zod'
import { maxGenerationUnits } from '../shared/domain.ts'

const args = z.tuple([
  z.string().trim().pipe(z.email().max(254)).transform((email) => email.toLowerCase()),
  z.string().regex(/^[1-9][0-9]*$/u).transform(Number).pipe(z.number().int().min(1).max(maxGenerationUnits)),
]).safeParse(process.argv.slice(2))

async function grant(email, units) {
  const { pool, transaction } = await import('../server/db.ts')
  try {
    return await transaction(async (client) => {
      const { rows: [account] } = await client.query(
        'SELECT id FROM public.users WHERE email = $1 FOR KEY SHARE', [email],
      )
      if (!account) return { error: '该邮箱尚未注册。' }

      await client.query('INSERT INTO manju_domain.accounts (id) VALUES ($1) ON CONFLICT DO NOTHING', [account.id])
      const { rows: [budget] } = await client.query(`
        INSERT INTO manju_domain.generation_budgets AS budget (account_id, available_units)
        VALUES ($1, $2::bigint)
        ON CONFLICT (account_id) DO UPDATE
        SET available_units = budget.available_units + EXCLUDED.available_units
        WHERE budget.available_units <= 9223372036854775807::bigint - budget.held_units - EXCLUDED.available_units
        RETURNING available_units::text AS available_units
      `, [account.id, units])
      if (!budget) return { error: '发放后会超过账户生成额度上限。' }
      return { availableUnits: budget.available_units }
    })
  } finally {
    await pool.end()
  }
}

if (!args.success) {
  console.error(`用法 node --env-file-if-exists=.env scripts/grant-generation-units.mjs 邮箱 额度\n额度须为 1 至 ${maxGenerationUnits} 的整数。`)
  process.exitCode = 1
} else {
  const [email, units] = args.data
  try {
    const result = await grant(email, units)
    if (result.error) {
      console.error(result.error)
      process.exitCode = 1
    } else {
      console.log(`已发放 ${units} 生成额度，当前可用 ${result.availableUnits}。`)
    }
  } catch {
    console.error('无法确认发放结果。请检查数据库配置和账户余额。')
    process.exitCode = 1
  }
}
