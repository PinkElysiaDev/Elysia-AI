import {
  assertPluginSqlAllowed,
  DatabaseService,
  DbDialect,
  SQLITE_MEMORY_PATH,
} from '@elysia-ai/database'
import {
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  ElysiaRootConfigSchema,
  type KernelHandle,
  RootChildGroup,
  Service,
} from '@elysia-ai/kernel'
import { sql } from 'kysely'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appendBililiveEventLog,
  asBililiveDb,
  BILILIVE_INIT_MIGRATION_VERSION,
  BILILIVE_MIGRATION_SCOPE,
  BILILIVE_MIGRATIONS,
  BILILIVE_PLUGIN_SHORT_NAME,
  BILILIVE_TABLE_NAMES,
  BililiveCloseReason,
  BililiveStatsBatcher,
  buildBililiveDdlStatements,
  DEFAULT_IDLE_SESSION_OFFSET_MS,
  ensureViewerNumber,
  mergeTopGuardLevel,
  pruneExpiredEventLogs,
  recoverOrphanedSessions,
} from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write: (): void => {} }
const NOW_MS = 1_735_000_000_000
const ONE_HOUR_MS = 60 * 60 * 1_000
const TEN_MINUTES_MS = 10 * 60 * 1_000
const MS_PER_DAY = 24 * 60 * 60 * 1_000
const RETENTION_DAYS = 30
const BATCH_DANMAKU_COUNT = 25
const GIFT_PRICE_FEN = 500
const SC_PRICE_FEN = 3_000
const GUARD_PRICE_FEN = 19_800
const EXPECTED_PLUGIN_INDEX_NAMES = [
  'idx_bililive__event_log_dedupe',
  'idx_bililive__event_log_room_ts',
  'idx_bililive__event_log_session',
  'idx_bililive__sessions_active',
  'idx_bililive__sessions_room',
  'idx_bililive__viewer_last_seen',
  'idx_bililive__viewer_room_user',
] as const

class StubDbConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context) {
    super(ctx, StubDbConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'migrations-test',
      loadedAt: Date.now(),
      data: ElysiaRootConfigSchema.parse({
        runtime: { log: { level: 'error' } },
        database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH, pool: { max: 1 } },
      }),
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return { rev: 1, snapshotHash: 'migrations-test', rawJsonc: '{}', data: {} }
  }
  getSecret(): string | undefined {
    return undefined
  }
  async setSecret(): Promise<void> {}
  async deleteSecret(): Promise<boolean> {
    return false
  }
  listSecretKeys(): readonly string[] {
    return []
  }
  validate() {
    return { ok: true, issues: [] }
  }
  async patch(): Promise<never> {
    throw new Error('not implemented')
  }
  async reloadFromDisk(): Promise<never> {
    throw new Error('not implemented')
  }
  watch() {
    return () => {}
  }
}

describe('plugin:bililive isolated migrations, constraints, session recovery, and 2s stats batcher', () => {
  let kernel: KernelHandle | null = null

  afterEach(async () => {
    if (kernel !== null) {
      await kernel.shutdown()
      kernel = null
    }
  })

  it('creates all 3 double-underscore tables, 7 indexes, zero cross-domain FKs, and valid PostgreSQL DDL', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubDbConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)

    const firstReport = await kernel.root.db.registerPluginMigrations(
      BILILIVE_PLUGIN_SHORT_NAME,
      BILILIVE_MIGRATIONS,
    )
    expect(firstReport).toEqual({
      scope: BILILIVE_MIGRATION_SCOPE,
      backupPath: null,
      applied: [BILILIVE_INIT_MIGRATION_VERSION],
      skipped: [],
    })

    // Re-running migration is idempotent.
    const secondReport = await kernel.root.db.registerPluginMigrations(
      BILILIVE_PLUGIN_SHORT_NAME,
      BILILIVE_MIGRATIONS,
    )
    expect(secondReport.applied).toEqual([])
    expect(secondReport.skipped).toEqual([BILILIVE_INIT_MIGRATION_VERSION])

    const tableRows = await sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'bililive__%' ORDER BY name ASC
    `.execute(kernel.root.db.kysely)
    expect(tableRows.rows.map((r) => r.name)).toEqual([...BILILIVE_TABLE_NAMES].sort())

    const indexRows = await sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_bililive__%' ORDER BY name ASC
    `.execute(kernel.root.db.kysely)
    expect(indexRows.rows.map((r) => r.name)).toEqual([...EXPECTED_PLUGIN_INDEX_NAMES])

    // Verify ZERO cross-domain foreign keys (only intra-plugin session_id -> bililive__sessions).
    for (const tableName of BILILIVE_TABLE_NAMES) {
      const fkRows = await sql<{ readonly table: string }>`
        PRAGMA foreign_key_list(${sql.raw(tableName)})
      `.execute(kernel.root.db.kysely)
      for (const fk of fkRows.rows) {
        expect(fk.table.startsWith('bililive__')).toBe(true)
      }
    }

    // Verify PostgreSQL dialect DDL passes MigrationRunner sandbox and uses BIGINT IDENTITY.
    const pgStatements = buildBililiveDdlStatements(DbDialect.POSTGRES)
    for (const statement of pgStatements) {
      assertPluginSqlAllowed(statement, BILILIVE_PLUGIN_SHORT_NAME)
    }
    const pgViewerTableDdl = pgStatements.find((stmt) => stmt.includes('bililive__viewer_stats'))
    expect(pgViewerTableDdl).toContain('BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY')
    expect(pgViewerTableDdl).toContain('first_seen_at   BIGINT NOT NULL')
  })

  it('enforces single active session per room, idempotent dedupe_key replay, orphaned session recovery, and retention pruning', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubDbConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.root.db.registerPluginMigrations(BILILIVE_PLUGIN_SHORT_NAME, BILILIVE_MIGRATIONS)

    const db = asBililiveDb(kernel.root.db.kysely)

    // Partial unique index enforces at most one open session per room.
    await db
      .insertInto('bililive__sessions')
      .values({
        id: 'sess-open-1',
        room_id: '10001',
        started_at: NOW_MS - ONE_HOUR_MS,
        ended_at: null,
        title: 'Stream 1',
        area_name: 'Virtual',
        first_event_at: NOW_MS - ONE_HOUR_MS,
        last_event_at: NOW_MS - ONE_HOUR_MS,
        peak_online: 100,
        stats_json: '{}',
        close_reason: null,
      })
      .execute()

    await expect(
      db
        .insertInto('bililive__sessions')
        .values({
          id: 'sess-open-duplicate',
          room_id: '10001',
          started_at: NOW_MS,
          ended_at: null,
          title: 'Dup',
          area_name: '',
          first_event_at: null,
          last_event_at: null,
          peak_online: 0,
          stats_json: '{}',
          close_reason: null,
        })
        .execute(),
    ).rejects.toThrow()

    // Second room with null last_event_at started 10 min ago -> recovers with ended_at = min(now, started_at + 30m) = now.
    await db
      .insertInto('bililive__sessions')
      .values({
        id: 'sess-open-recent',
        room_id: '20002',
        started_at: NOW_MS - TEN_MINUTES_MS,
        ended_at: null,
        title: 'Recent',
        area_name: '',
        first_event_at: null,
        last_event_at: null,
        peak_online: 0,
        stats_json: '{}',
        close_reason: null,
      })
      .execute()

    const recoveredCount = await recoverOrphanedSessions(kernel.root.db, NOW_MS)
    expect(recoveredCount).toBe(2)

    const recoveredOld = await db
      .selectFrom('bililive__sessions')
      .selectAll()
      .where('id', '=', 'sess-open-1')
      .executeTakeFirstOrThrow()
    expect(recoveredOld.close_reason).toBe(BililiveCloseReason.IDLE)
    expect(recoveredOld.ended_at).toBe(NOW_MS - ONE_HOUR_MS + DEFAULT_IDLE_SESSION_OFFSET_MS)

    const recoveredRecent = await db
      .selectFrom('bililive__sessions')
      .selectAll()
      .where('id', '=', 'sess-open-recent')
      .executeTakeFirstOrThrow()
    expect(recoveredRecent.close_reason).toBe(BililiveCloseReason.IDLE)
    expect(recoveredRecent.ended_at).toBe(NOW_MS)

    // Idempotent event log replay on (room_id, dedupe_key) ignores duplicates without error.
    const isInsertedFirst = await appendBililiveEventLog(kernel.root.db, {
      id: 'evt-id-1',
      roomId: '10001',
      sessionId: 'sess-open-1',
      eventType: 'bililive/gift',
      dedupeKey: 'gift:combo-999',
      priceFen: GIFT_PRICE_FEN,
      timestamp: NOW_MS,
    })
    const isInsertedDuplicate = await appendBililiveEventLog(kernel.root.db, {
      id: 'evt-id-2-different-pk',
      roomId: '10001',
      sessionId: 'sess-open-1',
      eventType: 'bililive/gift',
      dedupeKey: 'gift:combo-999',
      priceFen: GIFT_PRICE_FEN,
      timestamp: NOW_MS,
    })
    expect(isInsertedFirst).toBe(true)
    expect(isInsertedDuplicate).toBe(false)

    // Retention pruning deletes only events older than retentionDays.
    await appendBililiveEventLog(kernel.root.db, {
      id: 'evt-expired',
      roomId: '10001',
      sessionId: null,
      eventType: 'danmaku',
      timestamp: NOW_MS - (RETENTION_DAYS + 1) * MS_PER_DAY,
    })
    const prunedCount = await pruneExpiredEventLogs(kernel.root.db, RETENTION_DAYS, NOW_MS)
    expect(prunedCount).toBe(1)

    const remainingLogs = await db.selectFrom('bililive__event_log').select('id').execute()
    expect(remainingLogs.map((row) => row.id)).toEqual(['evt-id-1'])
  })

  it('assigns monotonic viewer #no and coalesces high-frequency viewer_stats via BililiveStatsBatcher', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubDbConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.root.db.registerPluginMigrations(BILILIVE_PLUGIN_SHORT_NAME, BILILIVE_MIGRATIONS)

    const no1 = await ensureViewerNumber(kernel.root.db, {
      roomId: '10001',
      userId: 'user-a',
      name: 'Alice',
      isAnchor: false,
      isAdmin: false,
      guardLevel: 3,
      timestamp: NOW_MS,
    })
    const no1Again = await ensureViewerNumber(kernel.root.db, {
      roomId: '10001',
      userId: 'user-a',
      name: 'Alice',
      isAnchor: false,
      isAdmin: false,
      guardLevel: 3,
      timestamp: NOW_MS,
    })
    const no2 = await ensureViewerNumber(kernel.root.db, {
      roomId: '10001',
      userId: 'user-b',
      name: 'Bob',
      isAnchor: false,
      isAdmin: false,
      guardLevel: 0,
      timestamp: NOW_MS,
    })
    expect(no1).toBe(1)
    expect(no1Again).toBe(1)
    expect(no2).toBe(2)

    const batcher = new BililiveStatsBatcher({ db: kernel.root.db })
    for (let i = 0; i < BATCH_DANMAKU_COUNT; i += 1) {
      batcher.enqueue({
        roomId: '10001',
        userId: 'user-a',
        name: 'AliceRenamed',
        isAnchor: false,
        isAdmin: true,
        guardLevel: 0, // Lower than initial guardLevel=3; top_guard_level must NOT downgrade!
        timestamp: NOW_MS + i,
        danmakuCount: 1,
      })
    }
    batcher.enqueue({
      roomId: '10001',
      userId: 'user-a',
      name: 'AliceRenamed',
      isAnchor: false,
      isAdmin: true,
      guardLevel: 0,
      timestamp: NOW_MS + 100,
      followAt: NOW_MS + 50,
      giftCount: 3,
      giftTotalFen: GIFT_PRICE_FEN,
      scCount: 1,
      scTotalFen: SC_PRICE_FEN,
      guardCount: 1,
      guardTotalFen: GUARD_PRICE_FEN,
      likeCount: 5,
      shareCount: 2,
      enterCount: 1,
    })

    expect(batcher.bufferedCount).toBe(1)
    const flushedRows = await batcher.flush()
    expect(flushedRows).toBe(1)
    expect(batcher.bufferedCount).toBe(0)

    const row = await asBililiveDb(kernel.root.db.kysely)
      .selectFrom('bililive__viewer_stats')
      .selectAll()
      .where('room_id', '=', '10001')
      .where('user_id', '=', 'user-a')
      .executeTakeFirstOrThrow()

    expect(row.no).toBe(1)
    expect(row.last_name).toBe('AliceRenamed')
    expect(row.is_admin).toBe(1)
    expect(row.top_guard_level).toBe(3)
    expect(row.follow_at).toBe(NOW_MS + 50)
    expect(row.danmaku_count).toBe(BATCH_DANMAKU_COUNT)
    expect(row.gift_count).toBe(3)
    expect(row.gift_total_fen).toBe(GIFT_PRICE_FEN)
    expect(row.sc_count).toBe(1)
    expect(row.sc_total_fen).toBe(SC_PRICE_FEN)
    expect(row.guard_count).toBe(1)
    expect(row.guard_total_fen).toBe(GUARD_PRICE_FEN)
    expect(row.like_count).toBe(5)
    expect(row.share_count).toBe(2)
    expect(row.enter_count).toBe(1)
  })

  it('tracks top_guard_level using Bilibili hierarchy (1=Governor > 2=Admiral > 3=Captain > 0=None) across upgrades and downgrades', async () => {
    expect(mergeTopGuardLevel(0, 3)).toBe(3)
    expect(mergeTopGuardLevel(3, 1)).toBe(1)
    expect(mergeTopGuardLevel(1, 3)).toBe(1)
    expect(mergeTopGuardLevel(1, 0)).toBe(1)
    expect(mergeTopGuardLevel(2, 3)).toBe(2)
    expect(mergeTopGuardLevel(3, 2)).toBe(2)
    expect(mergeTopGuardLevel(0, 0)).toBe(0)

    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubDbConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.root.db.registerPluginMigrations(BILILIVE_PLUGIN_SHORT_NAME, BILILIVE_MIGRATIONS)

    const batcher = new BililiveStatsBatcher({ db: kernel.root.db })
    const db = asBililiveDb(kernel.root.db.kysely)

    // Batch 1: Captain (3) -> Governor (1) in-memory coalescing upgrades top_guard_level to 1.
    batcher.enqueue({
      roomId: '10001',
      userId: 'guard-fan',
      name: 'Fan',
      isAnchor: false,
      isAdmin: false,
      guardLevel: 3,
      timestamp: NOW_MS,
    })
    batcher.enqueue({
      roomId: '10001',
      userId: 'guard-fan',
      name: 'Fan',
      isAnchor: false,
      isAdmin: false,
      guardLevel: 1,
      timestamp: NOW_MS + 10,
    })
    await batcher.flush()

    const afterUpgrade = await db
      .selectFrom('bililive__viewer_stats')
      .select(['guard_level', 'top_guard_level'])
      .where('room_id', '=', '10001')
      .where('user_id', '=', 'guard-fan')
      .executeTakeFirstOrThrow()
    expect(afterUpgrade).toEqual({ guard_level: 1, top_guard_level: 1 })

    // Batch 2: Subsequent Captain (3) observation MUST NOT overwrite top_guard_level=1.
    batcher.enqueue({
      roomId: '10001',
      userId: 'guard-fan',
      name: 'Fan',
      isAnchor: false,
      isAdmin: false,
      guardLevel: 3,
      timestamp: NOW_MS + 20,
    })
    await batcher.flush()

    const afterDowngradeToCaptain = await db
      .selectFrom('bililive__viewer_stats')
      .select(['guard_level', 'top_guard_level'])
      .where('room_id', '=', '10001')
      .where('user_id', '=', 'guard-fan')
      .executeTakeFirstOrThrow()
    expect(afterDowngradeToCaptain).toEqual({ guard_level: 3, top_guard_level: 1 })

    // Batch 3: Separate viewer upgrades from Captain (3) in DB to Admiral (2) across batches.
    batcher.enqueue({
      roomId: '10001',
      userId: 'upgrade-fan',
      name: 'UpgradeFan',
      isAnchor: false,
      isAdmin: false,
      guardLevel: 3,
      timestamp: NOW_MS,
    })
    await batcher.flush()
    batcher.enqueue({
      roomId: '10001',
      userId: 'upgrade-fan',
      name: 'UpgradeFan',
      isAnchor: false,
      isAdmin: false,
      guardLevel: 2,
      timestamp: NOW_MS + 30,
    })
    await batcher.flush()

    const afterDbUpgrade = await db
      .selectFrom('bililive__viewer_stats')
      .select(['guard_level', 'top_guard_level'])
      .where('room_id', '=', '10001')
      .where('user_id', '=', 'upgrade-fan')
      .executeTakeFirstOrThrow()
    expect(afterDbUpgrade).toEqual({ guard_level: 2, top_guard_level: 2 })
  })
})
