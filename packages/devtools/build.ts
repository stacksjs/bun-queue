import dtsx from 'bun-plugin-dtsx'

// The library: src/index.ts → dist/. The pages are not pre-rendered: the
// dashboard renders them from pages/ at runtime (`serveDashboard`), so the
// package ships pages/ and its components, partials, stores and functions.
await Bun.build({
  entrypoints: ['./src/index.ts'],
  outdir: './dist',
  target: 'bun',
  format: 'esm',
  splitting: true,
  sourcemap: 'external',
  minify: false,
  plugins: [dtsx()],
})

// eslint-disable-next-line no-console
console.log('Build complete!')
