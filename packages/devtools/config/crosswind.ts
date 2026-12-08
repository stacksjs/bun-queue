export interface CrosswindConfig {
  content: string[]
  output: string
  minify: boolean
  preflight: boolean
  cssVariables: boolean
}

const crosswindConfig: CrosswindConfig = {
  content: [
    './pages/**/*.stx',
    './partials/**/*.stx',
    './components/**/*.stx',
  ],
  output: './dist/crosswind.css',
  minify: false,
  preflight: true,
  cssVariables: true,
}

export default crosswindConfig
