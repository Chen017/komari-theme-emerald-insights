/**
 * 数据处理工具函数
 * 参考 React 版本的 RecordHelper.tsx 实现
 */

import dayjs from 'dayjs'

/** Preserve long observation gaps without inventing successes or packet loss. */
export function insertObservationGaps(rows: Record<string, unknown>[], keys: string[], intervalMs: number): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = []
  for (const row of rows) {
    const previous = result.at(-1)
    const previousMs = previous ? Date.parse(String(previous.time)) : Number.NaN
    if (Number.isFinite(previousMs) && Date.parse(String(row.time)) - previousMs > intervalMs * 3)
      result.push({ ...Object.fromEntries(keys.map(key => [key, null])), time: new Date(previousMs + intervalMs).toISOString(), observationGap: true })
    result.push(row)
  }
  return result
}

/** 负载记录格式 */
export interface RecordFormat {
  client: string
  time: string
  cpu: number | null
  gpu: number | null
  gpu_usage: number | null
  gpu_memory: number | null
  gpu_detailed?: {
    [index: number]: {
      usage: number | null
      memory: number | null
      temperature: number | null
      device_index?: number
      device_name?: string
      mem_total?: number
      mem_used?: number
    }
  }
  ram: number | null
  ram_total: number | null
  swap: number | null
  swap_total: number | null
  load: number | null
  temp: number | null
  disk: number | null
  disk_total: number | null
  net_in: number | null
  net_out: number | null
  net_total_up: number | null
  net_total_down: number | null
  process: number | null
  connections: number | null
  connections_udp: number | null
}

type AnyRecord = Record<string, any>

/**
 * 创建空值模板
 * 递归设置所有数值属性为 null，用于填充缺失的时间点
 */
function createNullTemplate(obj: unknown): unknown {
  if (obj === null || obj === undefined)
    return null
  if (typeof obj === 'number')
    return null
  if (typeof obj === 'string' || typeof obj === 'boolean')
    return obj
  if (Array.isArray(obj))
    return obj.map(createNullTemplate)
  if (typeof obj === 'object') {
    const res: Record<string, unknown> = {}
    for (const k in obj as Record<string, unknown>) {
      if (k === 'updated_at' || k === 'time')
        continue
      res[k] = createNullTemplate((obj as Record<string, unknown>)[k])
    }
    return res
  }
  return null
}

/**
 * 根据时间窗口和后端实际返回的采样间隔，推导 LoadChart 的对齐网格步长（秒）。
 * 当长周期查询（如 30/60/90 天）触发后端降采样（例如 500 点预算下返回 2h/3h/4h 桶）时，
 * 若仍按固定 1h 网格补点，会导致有效点被 null 隔开成为孤立点，进而使 CPU 折线渲染空白。
 */
export function resolveLoadChartIntervalSec<T extends { time?: string, updated_at?: string }>(
  data: T[],
  hours: number,
): number {
  const minute = 60
  const hour = minute * 60
  const baseInterval = hours <= 4 ? minute : hours > 120 ? hour : minute * 15
  if (data.length < 2)
    return baseInterval

  const timestamps = data
    .map(item => dayjs(item.time ?? item.updated_at ?? '').valueOf())
    .filter(ms => Number.isFinite(ms))
    .sort((a, b) => a - b)

  const deltasSec: number[] = []
  for (let i = 1; i < timestamps.length; i++) {
    const deltaSec = Math.round((timestamps[i]! - timestamps[i - 1]!) / 1000)
    if (deltaSec > 0)
      deltasSec.push(deltaSec)
  }
  if (!deltasSec.length)
    return baseInterval

  deltasSec.sort((a, b) => a - b)
  const p75 = deltasSec[Math.min(deltasSec.length - 1, Math.floor((deltasSec.length - 1) * 0.75))]!
  // Cap inferred step so a sparse outage never collapses the entire window into a few buckets.
  const maxInferredStep = Math.max(baseInterval, Math.ceil((Math.max(1, hours) * hour) / 100))
  if (p75 <= baseInterval || p75 > maxInferredStep)
    return baseInterval
  return p75
}

/**
 * 填充缺失的时间点
 * 两种模式：
 * 1. 固定长度（默认）：生成指定长度的时间窗口数据，以最后一个数据点为终点
 * 2. 可变长度：如果 totalSeconds 为 null，则从第一个数据点填充到最后一个
 *
 * @param data 输入数据数组，应有 time 或 updated_at 属性
 * @param intervalSec 时间点间隔（秒）
 * @param totalSeconds 要显示的总时长（秒），设为 null 则从第一个数据点开始
 * @param matchToleranceSec 匹配时间点的容差（秒），默认为 intervalSec
 */
export function fillMissingTimePoints<T extends { time?: string, updated_at?: string }>(
  data: T[],
  intervalSec: number = 10,
  totalSeconds: number | null = 180,
  matchToleranceSec?: number,
): T[] {
  if (!data.length)
    return []

  const getTime = (item: T) =>
    dayjs(item.time ?? item.updated_at ?? '').valueOf()

  // 预计算时间戳，避免重复解析
  const timedData = data.map(item => ({ item, timeMs: getTime(item) }))
  timedData.sort((a, b) => a.timeMs - b.timeMs)

  const firstItem = timedData[0]
  const lastItem = timedData.at(-1)

  if (!firstItem || !lastItem)
    return []

  const end = lastItem.timeMs
  const interval = intervalSec * 1000

  // 确定起始时间
  const start
    = totalSeconds !== null && totalSeconds > 0
      ? end - totalSeconds * 1000 + interval // 固定长度模式
      : firstItem.timeMs // 可变长度模式

  // 生成理想的时间点
  const timePoints: number[] = []
  for (let t = start; t <= end; t += interval) {
    timePoints.push(t)
  }

  // 创建空值模板
  const nullTemplate = createNullTemplate(lastItem.item) as T

  let dataIdx = 0
  const matchToleranceMs = (matchToleranceSec ?? intervalSec) * 1000

  const filled: T[] = timePoints.map((t) => {
    let found: T | undefined

    // 跳过太旧的数据点
    while (
      dataIdx < timedData.length
      && timedData[dataIdx]!.timeMs < t - matchToleranceMs
    ) {
      dataIdx++
    }

    const currentData = timedData[dataIdx]
    // 检查当前数据点是否在容差范围内，且不会抢占更靠近下一个网格点的未来样本
    const belongsToFutureSlot = currentData !== undefined
      && t + interval <= end
      && currentData.timeMs - t > interval / 2
    if (
      currentData
      && !belongsToFutureSlot
      && Math.abs(currentData.timeMs - t) <= matchToleranceMs
    ) {
      // Prefer the nearest sample, including a later point in the same tolerance.
      while (
        dataIdx + 1 < timedData.length
        && Math.abs(timedData[dataIdx + 1]!.timeMs - t) < Math.abs(timedData[dataIdx]!.timeMs - t)
      ) {
        dataIdx++
      }
      found = timedData[dataIdx]!.item
      dataIdx++
    }

    if (found) {
      // 找到则使用，但对齐时间到网格
      return { ...found, time: dayjs(t).toISOString() }
    }

    // 未找到则插入空值模板
    return { ...nullTemplate, time: dayjs(t).toISOString() } as T
  })

  return filled
}

/**
 * EWMA（指数加权移动平均）峰值裁剪
 * 使用指数加权移动平均算法平滑数据，同时检测并过滤突变值，填充 null/undefined 值
 *
 * @param data 输入数据数组
 * @param keys 需要处理的数值属性名数组
 * @param alpha 平滑因子
 * @param windowSize 突变检测窗口大小
 * @param spikeThreshold 突变阈值
 */
export function cutPeakValues(
  data: AnyRecord[],
  keys: string[],
  alpha: number = 0.3,
  windowSize: number = 15,
  spikeThreshold: number = 0.3,
  preserveGaps: boolean = false,
): AnyRecord[] {
  if (!data || data.length === 0)
    return data

  const result: AnyRecord[] = [...data]
  const halfWindow = Math.floor(windowSize / 2)

  for (const key of keys) {
    // 第一步：检测突变值；保留缺口时将突变压到邻域均值，不制造新断点。
    for (let i = 0; i < result.length; i++) {
      const currentRow = result[i]
      if (!currentRow)
        continue
      const currentValue = currentRow[key]

      if (currentValue != null && typeof currentValue === 'number') {
        const neighborValues: number[] = []

        // 收集窗口范围内的邻近有效值
        for (
          let j = Math.max(0, i - halfWindow);
          j <= Math.min(result.length - 1, i + halfWindow);
          j++
        ) {
          if (j === i)
            continue
          const neighborRow = result[j]
          if (!neighborRow)
            continue
          const neighbor = neighborRow[key]
          if (neighbor != null && typeof neighbor === 'number') {
            neighborValues.push(neighbor)
          }
        }

        // 如果有足够的邻近值进行突变检测
        if (neighborValues.length >= 2) {
          const neighborSum = neighborValues.reduce((sum, val) => sum + val, 0)
          const neighborMean = neighborValues.length > 0 ? neighborSum / neighborValues.length : 0

          // 检测突变
          if (neighborMean > 0) {
            const relativeChange = Math.abs(currentValue - neighborMean) / neighborMean
            if (relativeChange > spikeThreshold) {
              result[i] = { ...currentRow, [key]: preserveGaps ? neighborMean : null }
            }
          }
          else if (Math.abs(currentValue) > 10) {
            result[i] = { ...currentRow, [key]: preserveGaps ? neighborMean : null }
          }
        }
      }
    }

    // 第二步：使用 EWMA 平滑和填充
    let ewma: number | null = null

    for (let i = 0; i < result.length; i++) {
      const row = result[i]
      if (!row)
        continue
      const currentValue = row[key]

      if (currentValue != null && typeof currentValue === 'number') {
        if (ewma === null) {
          ewma = currentValue
        }
        else {
          ewma = alpha * currentValue + (1 - alpha) * ewma
        }
        result[i] = { ...row, [key]: ewma }
      }
      else if (preserveGaps && currentValue === null) {
        ewma = null
      }
      else if (!preserveGaps && ewma !== null) {
        result[i] = { ...row, [key]: ewma }
      }
    }
  }

  return result
}
