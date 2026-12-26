require('dotenv').config()
const usePg = String(process.env.USE_PG || '').toLowerCase() === 'true'

if (!usePg) {
  throw new Error('Filesystem database mode has been removed. Please set USE_PG=true.')
}

const { query, getClient } = require('../config/postgres')
const { walletQuery } = require('../lib/otp-wallet')
const { withSaleTimeCost } = require('../lib/profit-basis')

function toPositiveInt(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback
}

const UPSERT_CHUNK = toPositiveInt(process.env.PG_UPSERT_CHUNK || 100, 100)
const ORDER_TTL_MS = 24 * 60 * 60 * 1000
const KV_SYNC_KEYS = ['order', 'orderDeposit', 'zoomFlow', 'zoomBookings', 'promo', 'autoDeleteQueue']
const KV_DEFAULTS = {
  order: {},
  orderDeposit: {},
  zoomFlow: {},
  zoomBookings: [],
  promo: {
    enabled: false,
    groupId: '',
    groupName: '',
    groups: [],
    text: '',
    time: '08:00',
    timezone: 'Asia/Jakarta',
    lastSentDate: '',
    lastSentAt: 0,
  },
  autoDeleteQueue: [],
}

function removeExpiredOrders(orders, now = Date.now()) {
  if (!orders || typeof orders !== 'object' || Array.isArray(orders)) return 0

  let removed = 0
  for (const [userId, order] of Object.entries(orders)) {
    const createdAt = Number(order && (order.createdAt || order.startedAt))
    if (Number.isFinite(createdAt) && now - createdAt > ORDER_TTL_MS) {
      delete orders[userId]
      removed++
    }
  }
  return removed
}

function cloneJson(value) {
  if (value === null || typeof value !== 'object') return value
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    if (Array.isArray(value)) return value.map((item) => cloneJson(item))
    return { ...value }
  }
}

function resolveTransactionRefId(item) {
  return (item && (item.ref_id || item.reffId || item.order_id || item.orderId)) || null
}

function normalizeTransactionRecord(item) {
  const payload = item || {}
  const refId = resolveTransactionRefId(payload)
  return {
    refId,
    userId: (payload && (payload.user_id || payload.userId || payload.user)) || null,
    amount:
      (payload &&
        Number(
          payload.amount || payload.totalBayar || payload.price * (payload.jumlah || 1) || 0
        )) ||
      0,
    status: payload && (payload.status || null),
    meta: payload,
  }
}

function chunkArray(items, size) {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

class DatabasePG {
  constructor() {
    this.logger = console
    this._data = {}
    this._persisted = {
      users: new Map(),
      produk: new Map(),
      kv: new Map(),
    }
    this._productSqlBaseline = new Map()
    this._savePromise = null
    this._uncertainWalletSave = false
  }

  get data() {
    return this._data
  }
  set data(value) {
    this._data = value
  }

  async persistTransactions(items, executor = query) {
    const sourceItems = Array.isArray(items) ? items : [items]
    const normalized = sourceItems
      .map((item) => normalizeTransactionRecord(item))
      .filter((item) => item && item.refId)

    if (!normalized.length) return { ok: true, inserted: 0, skipped: sourceItems.length }

    let inserted = 0
    for (const chunk of chunkArray(normalized, UPSERT_CHUNK)) {
      const placeholders = []
      const params = []
      let paramIndex = 1

      for (const item of chunk) {
        placeholders.push(
          `($${paramIndex++},$${paramIndex++},$${paramIndex++},$${paramIndex++},$${paramIndex++})`
        )
        params.push(
          item.refId,
          item.userId,
          item.amount,
          item.status,
          JSON.stringify(item.meta || {})
        )
      }

      const sql = `INSERT INTO transaksi(ref_id, user_id, amount, status, meta) VALUES ${placeholders.join(',')} ON CONFLICT (ref_id) WHERE ref_id IS NOT NULL DO NOTHING`
      const result = await executor(sql, params)
      inserted += Number((result && result.rowCount) || 0)
    }

    return { ok: true, inserted, skipped: sourceItems.length - normalized.length }
  }

  async appendTransaction(item, { persist = true } = {}) {
    if (item?.id && item.id !== 'deposit' && item.id !== 'Deposit Saldo' && item.unitCost === undefined) {
      item = withSaleTimeCost(item, this._data.produk?.[item.id])
    }
    const normalized = normalizeTransactionRecord(item)
    if (!normalized.refId) {
      throw new Error('Transaction refId is required for persistence')
    }

    if (persist) {
      await this.persistTransactions([item])
    }

    if (!Array.isArray(this._data.transaksi)) this._data.transaksi = []
    const nextItem = cloneJson(item)
    const existingIndex = this._data.transaksi.findIndex(
      (entry) => resolveTransactionRefId(entry) === normalized.refId
    )
    if (existingIndex >= 0) {
      this._data.transaksi[existingIndex] = nextItem
    } else {
      this._data.transaksi.push(nextItem)
    }

    return nextItem
  }

  async saveOrders() {
    const orders = cloneJson(this._data.order || {})
    const baseline = JSON.parse(this._persisted.kv.get('order') || '{}')
    const client = await getClient()
    let merged
    try {
      await client.query('BEGIN')
      await client.query("INSERT INTO kv_store(key,value) VALUES('order','{}') ON CONFLICT DO NOTHING")
      merged = (await client.query("SELECT value FROM kv_store WHERE key='order' FOR UPDATE")).rows[0].value
      for (const user of new Set([...Object.keys(baseline), ...Object.keys(orders)])) {
        if (JSON.stringify(orders[user]) === JSON.stringify(baseline[user])) continue
        const next = orders[user]
        if (JSON.stringify(merged[user]) !== JSON.stringify(baseline[user]) &&
            !(next?.orderId && merged[user]?.orderId === next.orderId)) {
          // A completed order may have been removed durably by cleanup while
          // this process still holds its old baseline. Permit only a distinct
          // replacement after proving that old lifecycle is terminal.
          const previousId = baseline[user]?.orderId
          const replacesCleared = merged[user] === undefined && previousId &&
            next?.orderId && next.orderId !== previousId
          if (!replacesCleared) continue
          const previousState = (await client.query(
            'SELECT status FROM business_orders WHERE order_id=$1', [previousId]
          )).rows[0]?.status
          if (!['expired', 'cancelled', 'completed'].includes(previousState)) continue
        }
        if (next?.orderId) {
          const state = (await client.query('SELECT status FROM business_orders WHERE order_id=$1', [next.orderId])).rows[0]?.status
          if (['expired','cancelled','completed'].includes(state)) { delete merged[user]; continue }
        }
        if (next === undefined) delete merged[user]
        else merged[user] = next
      }
      await client.query("UPDATE kv_store SET value=$1::jsonb,updated_at=now() WHERE key='order'", [JSON.stringify(merged)])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
    for (const user of new Set([...Object.keys(orders), ...Object.keys(merged)])) {
      if (JSON.stringify(this._data.order?.[user]) !== JSON.stringify(orders[user])) continue
      if (merged[user] === undefined) delete this._data.order[user]
      else this._data.order[user] = cloneJson(merged[user])
    }
    this._persisted.kv.set('order', JSON.stringify(merged))
    return true
  }

  async saveOrderDeposits() {
    const deposits = cloneJson(this._data.orderDeposit || {})
    await query(
      'INSERT INTO kv_store(key,value) VALUES ($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
      ['orderDeposit', JSON.stringify(deposits)]
    )
    this._persisted.kv.set('orderDeposit', JSON.stringify(deposits))
    return true
  }

  _validateProductCode(id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) ||
        ['__proto__', 'constructor', 'prototype'].includes(id))
      throw new Error('Invalid product code')
  }

  async deleteProduct(id) {
    this._validateProductCode(id)
    const result = await query(`DELETE FROM produk WHERE id=$1 AND NOT EXISTS
      (SELECT 1 FROM business_orders WHERE product_id=$1 AND status NOT IN ('completed','expired','cancelled')) RETURNING id`, [id])
    if (!result.rowCount) throw new Error('Product has an active reservation or is missing')
    delete this._data.produk[id]
    this._persisted.produk.delete(id)
    this._productSqlBaseline.delete(id)
    return true
  }

  async createProduct(id, value) {
    this._validateProductCode(id)
    if (Object.hasOwn(this._data.produk || {}, id)) throw new Error('Product code already exists')
    const product = { ...cloneJson(value), id, stok: [], terjual: 0 }
    if (typeof product.name !== 'string' || !product.name.trim()) throw new Error('Product name is required')
    for (const key of ['priceB', 'priceS', 'priceG']) {
      product[key] = Number(product[key] ?? product.priceB)
      if (!Number.isFinite(product[key]) || product[key] < 0) throw new Error('Invalid product price')
    }
    const result = await query(
      `INSERT INTO produk(id,name,price,stock,data) VALUES ($1,$2,$3,0,$4::jsonb)
       ON CONFLICT (id) DO NOTHING RETURNING data`,
      [id, product.name, product.priceB, JSON.stringify(product)]
    )
    if (!result.rowCount) throw new Error('Product code already exists')
    this._data.produk[id] = cloneJson(product)
    this._persisted.produk.set(id, JSON.stringify(product))
    this._productSqlBaseline.delete(id)
    return product
  }

  async renameProduct(oldId, newId) {
    this._validateProductCode(oldId)
    this._validateProductCode(newId)
    if (oldId === newId || Object.hasOwn(this._data.produk || {}, newId))
      throw new Error('Product code already exists')
    if (this._savePromise) await this._savePromise
    const current = this._data.produk?.[oldId]
    const baseline = this._productSqlBaseline.get(oldId) || this._persisted.produk.get(oldId)
    if (!current || !baseline) throw new Error('Product not found; reload catalogue')
    // ponytail: reject active checkouts rather than migrate order/history identities.
    if (Object.values(this._data.order || {}).some(order =>
      order && [order.id, order.productId, order.product_id, order.idproduk].includes(oldId)))
      throw new Error('Product has a pending order')
    const product = { ...cloneJson(current), id: newId }
    const result = await query(
      `UPDATE produk SET id=$2,data=$3::jsonb,name=$4,price=$5,updated_at=now()
       WHERE id=$1 AND data=$6::jsonb
         AND NOT EXISTS (SELECT 1 FROM business_orders WHERE product_id=$1
           AND status NOT IN ('completed','cancelled','expired'))
       RETURNING data`,
      [oldId, newId, JSON.stringify(product), product.name, Number(product.priceB), baseline]
    )
    if (!result.rowCount)
      throw Object.assign(new Error('Stale product snapshot or active order; reload before retrying'), { code: '40001' })
    // Keep edits made while SQL was pending dirty; never rewrite transaction identities.
    const latest = this._data.produk[oldId]
    this._data.produk[newId] = { ...latest, id: newId }
    delete this._data.produk[oldId]
    this._persisted.produk.delete(oldId)
    this._productSqlBaseline.delete(oldId)
    this._persisted.produk.set(newId, JSON.stringify(product))
    this._productSqlBaseline.delete(newId)
    return product
  }

  async refreshReservationState() {
    await this.saveOrders()
    for (const id of Object.keys(this._data.produk || {})) await this.refreshProductSnapshot(id)
  }

  async refreshProductSnapshot(productId) {
    const baseline = this._persisted.produk.get(productId)
    const current = this._data.produk?.[productId]
    // Do not discard a pending owner edit or publish a read over a newer local write.
    if (JSON.stringify(current) !== baseline) return false
    const result = await query('SELECT data FROM produk WHERE id=$1', [productId])
    if (this._persisted.produk.get(productId) !== baseline ||
        JSON.stringify(this._data.produk?.[productId]) !== baseline) return false
    if (!result.rows.length) return false
    const product = cloneJson(result.rows[0].data || {})
    this._data.produk[productId] = product
    this._productSqlBaseline.delete(productId)
    this._persisted.produk.set(productId, JSON.stringify(product))
    return true
  }

  async addProductStock(productId, items) {
    const stockItems = Array.isArray(items) ? items.filter((item) => typeof item === 'string' && item.trim()) : []
    if (!stockItems.length) throw new Error('Stock items are required')
    const result = await query(
      `UPDATE produk SET
         data=jsonb_set(COALESCE(data,'{}'::jsonb),'{stok}',COALESCE(data->'stok','[]'::jsonb) || to_jsonb($2::text[]),true),
         stock=jsonb_array_length(COALESCE(data->'stok','[]'::jsonb) || to_jsonb($2::text[])),
         updated_at=now()
       WHERE id=$1 RETURNING data,stock`,
      [productId, stockItems]
    )
    if (!result.rowCount) throw new Error('Product not found')
    const product = result.rows[0].data || {}
    this._data.produk[productId] = cloneJson(product)
    this._productSqlBaseline.delete(productId)
    this._persisted.produk.set(productId, JSON.stringify(product))
    return Number(result.rows[0].stock || 0)
  }

  async clearProductStock(productId) {
    const result = await query(
      `UPDATE produk SET data=jsonb_set(COALESCE(data,'{}'::jsonb),'{stok}','[]'::jsonb,true),stock=0,updated_at=now()
       WHERE id=$1 RETURNING data`,
      [productId]
    )
    if (!result.rowCount) throw new Error('Product not found')
    const previous = Array.isArray(this._data.produk[productId]?.stok)
      ? this._data.produk[productId].stok.length
      : 0
    this._data.produk[productId] = cloneJson(result.rows[0].data || {})
    this._productSqlBaseline.delete(productId)
    this._persisted.produk.set(productId, JSON.stringify(this._data.produk[productId]))
    return previous
  }

  async pickProductStock(productId, numbers) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const result = await client.query('SELECT data FROM produk WHERE id=$1 FOR UPDATE', [productId])
      if (!result.rowCount) throw new Error('Product not found')
      const product = result.rows[0].data || {}
      const stock = Array.isArray(product.stok) ? product.stok : []
      const unique = [...new Set(numbers)].sort((a, b) => b - a)
      if (!unique.length || unique.some((number) => !Number.isInteger(number) || number < 1 || number > stock.length))
        throw new Error('Invalid stock number')
      const picked = []
      for (const number of unique) picked.unshift({ number, data: stock.splice(number - 1, 1)[0] })
      product.stok = stock
      await client.query('UPDATE produk SET data=$2::jsonb,stock=$3,updated_at=now() WHERE id=$1', [
        productId,
        JSON.stringify(product),
        stock.length,
      ])
      await client.query('COMMIT')
      this._data.produk[productId] = cloneJson(product)
      this._productSqlBaseline.delete(productId)
      this._persisted.produk.set(productId, JSON.stringify(product))
      return { picked, remaining: stock.length }
    } catch (error) {
      try { await client.query('ROLLBACK') } catch {}
      throw error
    } finally {
      client.release()
    }
  }

  async reserveProductStock(sender, productId, quantity) {
    const order = this._data.order && this._data.order[sender]
    if (!order) throw new Error('Pending order not found')
    if (Array.isArray(order.fulfillmentReservation)) return order.fulfillmentReservation

    const client = await getClient()
    try {
      await client.query('BEGIN')
      const result = await client.query('SELECT data FROM produk WHERE id=$1 FOR UPDATE', [productId])
      if (!result.rowCount) throw new Error('Product not found')
      const product = result.rows[0].data || {}
      const stock = Array.isArray(product.stok) ? product.stok : []
      if (stock.length < quantity) {
        await client.query('ROLLBACK')
        return null
      }
      const reservation = stock.splice(0, quantity)
      product.stok = stock
      product.terjual = Number(product.terjual || 0) + quantity
      delete product.stock
      order.fulfillmentReservation = reservation
      await client.query('UPDATE produk SET data=$2::jsonb,stock=$3 WHERE id=$1', [
        productId,
        JSON.stringify(product),
        stock.length,
      ])
      await client.query(
        'INSERT INTO kv_store(key,value) VALUES ($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',
        ['order', JSON.stringify(this._data.order)]
      )
      await client.query('COMMIT')
      this._data.produk[productId] = cloneJson(product)
      this._productSqlBaseline.delete(productId)
      this._persisted.produk.set(productId, JSON.stringify(product))
      this._persisted.kv.set('order', JSON.stringify(this._data.order))
      return reservation
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch {}
      throw error
    } finally {
      client.release()
    }
  }

  async load() {
    const snapshot = {}
    const startedAt = Date.now()
    const profile = (name, promise) =>
      promise.then((result) => {
        this.logger.log(`[DBPG] Startup load ${name}: ${Date.now() - startedAt}ms`)
        return result
      })

    const usersPromise = profile('users', query('SELECT user_id, saldo, role, data FROM users'))
    const transaksiPromise = profile(
      'transaksi',
      query('SELECT meta FROM transaksi ORDER BY id ASC')
    )
    const produkPromise = profile('produk', query('SELECT id, data FROM produk'))
    const settingsPromise = profile('settings', query('SELECT key, value FROM settings'))
    const kvPromise = KV_SYNC_KEYS.length
      ? profile(
          'kv_store',
          query('SELECT key, value FROM kv_store WHERE key = ANY($1::text[])', [KV_SYNC_KEYS])
        )
      : Promise.resolve({ rows: [] })

    const users = await usersPromise
    snapshot.users = {}
    for (const row of users.rows) {
      const merged = row.data && typeof row.data === 'object' ? { ...row.data } : {}
      merged.saldo = Number(row.saldo || 0)
      merged.role = row.role || merged.role || 'bronze'
      snapshot.users[row.user_id] = merged
    }

    const tr = await transaksiPromise
    snapshot.transaksi = tr.rows.map((r) => r.meta)

    // produk
    const produk = await produkPromise
    snapshot.produk = {}
    for (const row of produk.rows) {
      const value = row.data || {}
      const bronze = Number(value.priceB ?? value.price ?? value.harga ?? 0)
      snapshot.produk[row.id] = {
        ...value,
        priceB: bronze,
        priceS: Number(value.priceS ?? value.price_silver ?? bronze),
        priceG: Number(value.priceG ?? value.price_gold ?? bronze),
      }
    }

    // settings
    const settings = await settingsPromise
    snapshot.setting = {}
    for (const row of settings.rows) snapshot.setting[row.key] = row.value

    if (KV_SYNC_KEYS.length) {
      try {
        const kvRows = await kvPromise
        for (const row of kvRows.rows) {
          if (!row || !row.key) continue
          const storedValue = typeof row.value === 'undefined' ? KV_DEFAULTS[row.key] : row.value
          if (typeof storedValue !== 'undefined') {
            snapshot[row.key] = cloneJson(storedValue)
          }
        }
      } catch (e) {
        try {
          console.error('[DBPG] Failed loading kv_store keys:', e.message)
        } catch {}
      }

      for (const key of KV_SYNC_KEYS) {
        if (typeof snapshot[key] === 'undefined' && typeof KV_DEFAULTS[key] !== 'undefined') {
          snapshot[key] = cloneJson(KV_DEFAULTS[key])
        }
      }
    }

    // sewa is runtime-only here; reload must not discard its initialized map.
    snapshot.sewa = this._data?.sewa || {}
    this._data = snapshot
    this._resetPersistedState()
    // Compare-and-swap must use the exact stored JSON, not display normalization.
    this._productSqlBaseline = new Map(produk.rows.map((row) => [row.id, JSON.stringify(row.data || {})]))
    await this.cleanupExpiredOrders()

    // dynamic tables made by migration (arrays as item, objects as k/v)
    // We won't eagerly load all to keep startup fast.
    return this._data
  }

  async cleanupExpiredOrders() {
    const removedOrders = removeExpiredOrders(this._data && this._data.order)
    if (!removedOrders) return 0

    await this.saveOrders()
    this.logger.log(`[DBPG] Removed ${removedOrders} expired pending order(s)`)
    return removedOrders
  }

  _resetPersistedState() {
    this._productSqlBaseline.clear()
    this._persisted.users = new Map(
      Object.entries(this._data.users || {}).map(([id, value]) => [id, JSON.stringify(value || {})])
    )
    this._persisted.produk = new Map(
      Object.entries(this._data.produk || {}).map(([id, value]) => [
        id,
        JSON.stringify(value || {}),
      ])
    )
    this._persisted.kv = new Map(
      KV_SYNC_KEYS.map((key) => [
        key,
        JSON.stringify(
          this._data && typeof this._data[key] !== 'undefined' ? this._data[key] : KV_DEFAULTS[key]
        ),
      ])
    )
  }

  async save() {
    if (this._savePromise) return this._savePromise
    this._savePromise = this._saveDirty()
    try {
      return await this._savePromise
    } finally {
      this._savePromise = null
    }
  }

  async _saveDirty() {
    if (this._uncertainWalletSave)
      throw new Error(
        'Wallet save outcome unknown; reconcile SQL balances and restart before saving again'
      )
    let hadError = false
    const domains = [
      {
        name: 'users',
        entries: Object.entries(this._data.users || {}),
        // ponytail: preserve legacy deltas, not absolute sets; migrate writers before removing snapshots.
        sql: (
          values
        ) => `WITH input(user_id, saldo, role, data, delta) AS (VALUES ${values.join(',')})
                    INSERT INTO users(user_id, saldo, role, data) SELECT user_id, saldo, role, data FROM input
                    ON CONFLICT (user_id) DO UPDATE SET
                    saldo=users.saldo + (SELECT delta FROM input WHERE input.user_id=EXCLUDED.user_id),
                    role=EXCLUDED.role, data=EXCLUDED.data`,
        row: ([id, value], index) => {
          const saldo = Number(value.saldo ?? 0)
          const previous = JSON.parse(this._persisted.users.get(id) || '{}')
          const baseline = Number(previous.saldo ?? 0)
          if (!Number.isFinite(saldo) || !Number.isFinite(baseline))
            throw new Error('Invalid snapshot saldo')
          return {
            values: `($${index}::text,$${index + 1}::numeric,$${index + 2}::text,$${index + 3}::jsonb,$${index + 4}::numeric)`,
            params: [id, saldo, value.role || 'bronze', JSON.stringify(value), saldo - baseline],
          }
        },
      },
      {
        name: 'produk',
        entries: Object.entries(this._data.produk || {}),
        // PostgreSQL wins if an owner mutation raced this legacy snapshot save.
        sql: (values) => `WITH input(id,name,price,stock,data,baseline) AS (VALUES ${values.join(',')})
          UPDATE produk p SET name=input.name,price=input.price,stock=input.stock,data=input.data
          FROM input WHERE p.id=input.id AND p.data=input.baseline RETURNING p.id`,
        row: ([id, value], index) => ({
          values: `($${index}::text,$${index + 1}::text,$${index + 2}::numeric,$${index + 3}::integer,$${index + 4}::jsonb,$${index + 5}::jsonb)`,
          params: [
            id,
            (value && (value.name || value.nama)) || null,
            Number((value && (value.priceB ?? value.price ?? value.harga)) || 0),
            Number((value && (value.stock || (value.stok ? value.stok.length : 0))) || 0),
            JSON.stringify(value || {}),
            this._productSqlBaseline.get(id) || this._persisted.produk.get(id) || '{}',
          ],
        }),
      },
    ]

    for (const domain of domains) {
      const dirty = domain.entries
        .map(([id, value]) => ({
          id,
          value: cloneJson(value || {}),
          serialized: JSON.stringify(value || {}),
        }))
        .filter(({ id, serialized }) => this._persisted[domain.name].get(id) !== serialized)
      for (const chunk of chunkArray(dirty, UPSERT_CHUNK)) {
        const values = []
        const params = []
        let index = 1
        for (const { id, value } of chunk) {
          const row = domain.row([id, value], index)
          values.push(row.values)
          params.push(...row.params)
          index += row.params.length
        }
        try {
          // Never replay a balance delta after an ambiguous connection failure.
          const result = await (domain.name === 'users' ? walletQuery : query)(domain.sql(values), params)
          const conflict = domain.name === 'produk' && result.rowCount !== chunk.length
          const confirmed = new Set((result.rows || []).map((row) => row.id))
          for (const { id, serialized } of chunk) {
            if (conflict && !confirmed.has(id)) continue
            this._persisted[domain.name].set(id, serialized)
            if (domain.name === 'produk') this._productSqlBaseline.delete(id)
          }
          if (conflict)
            throw Object.assign(new Error('Stale product snapshot; reload before retrying'), { code: '40001' })
        } catch (e) {
          if (domain.name === 'produk' && e.code === '40001') throw e
          if (
            domain.name === 'users' &&
            (!/^[0-9A-Z]{5}$/.test(e.code || '') || /^(08|57|58)/.test(e.code))
          ) {
            this._uncertainWalletSave = true
            throw e
          }
          hadError = true
          try {
            console.error(`[DBPG] Failed to persist ${domain.name}:`, e.message)
          } catch {}
        }
      }
    }

    for (const key of KV_SYNC_KEYS) {
      const value =
        this._data && typeof this._data[key] !== 'undefined' ? this._data[key] : KV_DEFAULTS[key]
      const serialized = JSON.stringify(value)
      if (this._persisted.kv.get(key) === serialized) continue
      try {
        if (key === 'order') { await this.saveOrders(); continue }
        await query(
          'INSERT INTO kv_store(key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()',
          [key, serialized]
        )
        this._persisted.kv.set(key, serialized)
      } catch (e) {
        hadError = true
        try {
          console.error('[DBPG] Failed to persist kv_store key:', e.message)
        } catch {}
      }
    }

    return !hadError
  }
}

module.exports = DatabasePG
