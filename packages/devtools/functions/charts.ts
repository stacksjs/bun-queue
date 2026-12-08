/**
 * Chart.js dark theme defaults, dataset factories, and in-place update helpers.
 */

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
export function createLineDataset(label: string, data: number[], color: string): Record<string, unknown> {
  return {
    label,
    data,
    borderColor: color,
    backgroundColor: color.replace(')', ', 0.1)').replace('rgb', 'rgba'),
    fill: true,
    tension: 0.4,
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
  const ChartCtor = (globalThis as any).Chart
  if (!ChartCtor) return null
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  return new ChartCtor(ctx, config)
}
