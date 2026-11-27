import type { DatabaseSync } from 'node:sqlite';
import type { TaskEvent, TaskEventKind } from '../types.js';

interface EventRow {
  seq: number;
  task_id: string;
  step: number;
  kind: TaskEventKind;
  duration_ms: number | null;
  payload_json: string;
  created_at: number;
}

export class EventLog {
  constructor(private readonly db: DatabaseSync) {}

  record(input: {
    taskId: string;
    step: number;
    kind: TaskEventKind;
    durationMs?: number;
    payload?: Record<string, unknown>;
  }): void {
    this.db
      .prepare(
        `INSERT INTO task_events (task_id, step, kind, duration_ms, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.taskId,
        input.step,
        input.kind,
        input.durationMs ?? null,
        JSON.stringify(input.payload ?? {}),
        Date.now()
      );
  }

  list(taskId: string): TaskEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY seq ASC')
      .all(taskId) as unknown as EventRow[];
    return rows.map(row => ({
      seq: row.seq,
      taskId: row.task_id,
      step: row.step,
      kind: row.kind,
      durationMs: row.duration_ms,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      createdAt: row.created_at,
    }));
  }
}
