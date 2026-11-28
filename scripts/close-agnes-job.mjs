import { z } from 'zod'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const args = z.tuple([uuid, uuid, z.literal('--vendor-checked'), z.literal('--asset-image').optional()]).safeParse(process.argv.slice(2))

async function closeJob(projectId, jobId, assetImage) {
  const { pool } = await import('../server/db.ts')
  try {
    if (assetImage) {
      const { resolveUncertainAssetImageJob } = await import('../server/asset-image-worker.ts')
      await resolveUncertainAssetImageJob({ projectId, jobId })
      return
    }
    const { resolveUncertainGenerationJob } = await import('../server/generation-worker.ts')
    const { rows: [job] } = await pool.query(`
      SELECT job.state, job.kind = 'video' AND job.external_task_id IS NOT NULL
             AND job.provider_poll_until > clock_timestamp() AS polling
      FROM manju_domain.generation_jobs job
      JOIN manju_domain.generation_job_approvals approval
        ON (approval.project_id, approval.job_id) = (job.project_id, job.id)
      WHERE (job.project_id, job.id) = ($1, $2)
        AND (approval.provider_id = 'agnes' OR approval.provider_id ~ '^desktop-(image|video)-[a-f0-9]{24}$')
    `, [projectId, jobId])
    if (!job || job.state !== 'uncertain') return '找不到可以关闭的待核对模型任务。'
    if (job.polling) return '视频仍在自动查回结果，请等待查询完成。'

    await resolveUncertainGenerationJob({ projectId, jobId }, {
      state: 'failed', actualUnits: 0, failureCode: 'execution_failed',
    })
  } finally {
    await pool.end()
  }
}

if (!args.success) {
  console.error('用法 node --env-file-if-exists=.env scripts/close-agnes-job.mjs 项目UUID 任务UUID --vendor-checked [--asset-image]\n在模型服务核实任务无可取回的成片或图片后再运行。')
  process.exitCode = 1
} else {
  const [projectId, jobId, , assetImage] = args.data
  try {
    const error = await closeJob(projectId, jobId, assetImage)
    if (error) {
      console.error(error)
      process.exitCode = 1
    } else {
      console.log('任务已记为失败，预留的生成额度已释放。')
    }
  } catch {
    console.error('无法确认关闭结果。请核对数据库配置和任务状态。')
    process.exitCode = 1
  }
}
