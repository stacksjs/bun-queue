declare const stxConfig: StxDashboardConfig;
export declare interface StxDashboardConfig {
  componentsDir: string
  partialsDir: string
  app: {
    head: {
      title: string
      meta: Array<Record<string, string>>
      script: Array<Record<string, string | boolean>>
      bodyClass: string
    }
  }
  css: string
  router: {
    container: string
  }
}
export default stxConfig;
