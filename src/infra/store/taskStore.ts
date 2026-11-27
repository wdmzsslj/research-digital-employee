import type { DatabaseSync } from 'node:sqlite';
import type { CheckpointRecord, LlmMessage, LlmUsage, TaskRecord, TaskStatus } from '../types.js';

interface TaskRow {
  id: string;
  employee_id: string;
  goal: string;
  status: TaskStatus;
  current_step: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  total_input_tokens: number;
  total_cached_tokens: number;
  total_output_tokens: number;
  compaction_count: number;
  final_report_path: string | null;
  failure_reason: string | null;
  created_at: number;
  updated_at: number;
}

interface CheckpointRow {
  task_id: string;
  step: number;
  messages_json: string;
  plan_snapshot: string | null;
  created_at: number;
}

function mapTask(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    employeeId: row.employee_id,
    goal: row.goal,
    status: row.status,
    currentStep: row.current_step,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    totalInputTokens: row.total_input_tokens,
    totalCachedTokens: row.total_cached_tokens,
    totalOutputTokens: row.total_output_tokens,
    compactionCount: row.compaction_count,
    finalReportPath: row.final_report_path,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class TaskStore {
  constructor(private readonly db: DatabaseSync) {}

  createTask(input: { id: string; employeeId: string; goal: string }): TaskRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO tasks (id, employee_id, goal, status, current_step, created_at, updated_at)
         VALUES (?, ?, ?, 'running', 0, ?, ?)`
      )
      .run(input.id, input.employeeId, input.goal, now, now);
    return this.getTask(input.id)!;
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as
      | TaskRow
      | undefined;
    return row ? mapTask(row) : null;
  }

  listTasks(limit = 20): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as TaskRow[];
    return rows.map(mapTask);
  }

  /**
   * Optimistic lease acquisition so two processes cannot concurrently run or resume the same task.
   * Expired leases are automatically reclaimable after a process crash.
   */
  acquireLease(taskId: string, owner: string, leaseTtlMs = 120_000): boolean {
    const now = Date.now();
    const expiresAt = now + leaseTtlMs;
    const res = this.db
      .prepare(
        `UPDATE tasks
         SET lease_owner = ?, lease_expires_at = ?, status = 'running', updated_at = ?
         WHERE id = ?
           AND status IN ('running', 'interrupted', 'failed')
           AND (lease_owner IS NULL OR lease_owner = ? OR lease_expires_at < ?)`
      )
      .run(owner, expiresAt, now, taskId, owner, now);
    return Number(res.changes) === 1;
  }

  renewLease(taskId: string, owner: string, leaseTtlMs = 120_000): boolean {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE tasks
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND lease_owner = ?`
      )
      .run(now + leaseTtlMs, now, taskId, owner);
    return Number(res.changes) === 1;
  }

  releaseLease(taskId: string, owner: string, nextStatus: TaskStatus, detail?: {
    finalReportPath?: string | null;
    failureReason?: string | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE tasks
         SET status = ?,
             lease_owner = NULL,
             lease_expires_at = NULL,
             final_report_path = COALESCE(?, final_report_path),
             failure_reason = ?,
             updated_at = ?
         WHERE id = ? AND (lease_owner = ? OR lease_owner IS NULL)`
      )
      .run(
        nextStatus,
        detail?.finalReportPath ?? null,
        detail?.failureReason ?? null,
        now,
        taskId,
        owner
      );
  }

  addUsage(taskId: string, usage: LlmUsage): void {
    this.db
      .prepare(
        `UPDATE tasks
         SET total_input_tokens = total_input_tokens + ?,
             total_cached_tokens = total_cached_tokens + ?,
             total_output_tokens = total_output_tokens + ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, Date.now(), taskId);
  }

  incrementCompaction(taskId: string): void {
    this.db
      .prepare(
        `UPDATE tasks
         SET compaction_count = compaction_count + 1, updated_at = ?
         WHERE id = ?`
      )
      .run(Date.now(), taskId);
  }

  saveCheckpoint(input: {
    taskId: string;
    step: number;
    messages: LlmMessage[];
    planSnapshot?: string | null;
  }): void {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO task_checkpoints (task_id, step, messages_json, plan_snapshot, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(
          input.taskId,
          input.step,
          JSON.stringify(input.messages),
          input.planSnapshot ?? null,
          now
        );
      this.db
        .prepare('UPDATE tasks SET current_step = ?, updated_at = ? WHERE id = ?')
        .run(input.step, now, input.taskId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getLatestCheckpoint(taskId: string): CheckpointRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM task_checkpoints
         WHERE task_id = ?
         ORDER BY step DESC
         LIMIT 1`
      )
      .get(taskId) as CheckpointRow | undefined;
    if (!row) return null;
    return {
      taskId: row.task_id,
      step: row.step,
      messages: JSON.parse(row.messages_json) as LlmMessage[],
      planSnapshot: row.plan_snapshot,
      createdAt: row.created_at,
    };
  }
}
