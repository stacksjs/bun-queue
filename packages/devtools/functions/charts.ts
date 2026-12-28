/**
 * Chart.js dark theme defaults, dataset factories, and in-place update helpers.
 */
import { ArcElement, CategoryScale, Chart, DoughnutController, Filler, Legend, LinearScale, LineController, LineElement, PointElement, Tooltip } from 'chart.js'

Chart.register(ArcElement, CategoryScale, DoughnutController, Filler, Legend, LinearScale, LineController, LineElement, PointElement, Tooltip)

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** Axis labels in the viewer's time zone for intervals of the given length. */
export function timeLabels(timestamps: number[], interval: number): string[] {
  const time: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' }
  const date: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }
  const options = interval >= DAY ? date : interval > HOUR ? { ...date, ...time } : time
  const format = new Intl.DateTimeFormat(undefined, options)
  return timestamps.map(timestamp => format.format(timestamp))
}

/** What a count per interval of this length is, such as "Jobs per hour". */
export function countLabel(interval: number): string {
  const [unit, length] = interval >= DAY ? ['day', DAY] : interval >= HOUR ? ['hour', HOUR] : ['minute', 60_000]
  const count = interval / Number(length)
  return count === 1 ? `Jobs per ${unit}` : `Jobs per ${count} ${unit}s`
}

/** Chart.js dark theme options with optional overrides */
export function chartOptions(overrides?: Record<string, unknown>): Record<string, unknown> {
  const defaults = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { display: false },
    },
    scales: {
      x: {
        grid: { color: 'rgba(39,39,42,0.5)' },
        ticks: { color: '#a1a1aa', font: { size: 10 }, maxRotation: 0, maxTicksLimit: 10 },
      },
      y: {
        grid: { color: 'rgba(39,39,42,0.5)' },
        ticks: { color: '#a1a1aa', font: { size: 10 } },
        beginAtZero: true,
      },
    },
    interaction: {
      intersect: false,
      mode: 'index',
    },
  }
  return overrides ? Object.assign({}, defaults, overrides) : defaults
}

/** Create a Chart.js line dataset with sensible defaults */
export function createLineDataset(label: string, data: Array<number | null>, color: string): Record<string, unknown> {
  return {
    label,
    data,
    borderColor: color,
    backgroundColor: color.replace(')', ', 0.1)').replace('rgb', 'rgba'),
    fill: true,
    // Curves would dip below zero and suggest values between the intervals
    tension: 0,
    spanGaps: true,
    pointRadius: 0,
    pointHitRadius: 10,
    borderWidth: 2,
  }
}

/**
 * Update an existing Chart.js instance in-place without flicker, or create a new one.
 */
export function upsertChart(
  existing: any,
  canvas: HTMLCanvasElement | null | undefined,
  config: Record<string, any>,
): any {
  if (!canvas) return existing
  if (existing && existing.canvas === canvas) {
    existing.data.labels = config.data.labels
    existing.data.datasets = config.data.datasets
    existing.update('none')
    return existing
  }
  if (existing && typeof existing.destroy === 'function') {
    existing.destroy()
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  return new Chart(ctx, config as any)
}
