/* eslint-disable no-console */
import type { LogLevel } from './types'
import { config } from './config'

const LOG_LEVELS: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  silent: 4,
}

export class Logger {
  private explicitLevel: LogLevel | null = null
  private queueName?: string

  constructor(queueName?: string) {
    this.queueName = queueName
  }

  setLevel(level: LogLevel): void {
    this.explicitLevel = level
  }

  private getEffectiveLevel(): LogLevel {
    if (this.explicitLevel) return this.explicitLevel
    if (config.verbose === false) return 'warn'
    return config.logLevel || 'info'
  }

  private formatMessage(message: string): string {
    const timestamp = new Date().toISOString()
    const prefix = this.queueName ? `[queue:${this.queueName}]` : '[queue]'
    return `${timestamp} ${prefix} ${message}`
  }

  debug(message: string, ...args: any[]): void {
    if (LOG_LEVELS[this.getEffectiveLevel()] <= LOG_LEVELS.debug) {
      console.debug(this.formatMessage(message), ...args)
    }
  }

  info(message: string, ...args: any[]): void {
    if (LOG_LEVELS[this.getEffectiveLevel()] <= LOG_LEVELS.info) {
      console.info(this.formatMessage(message), ...args)
    }
  }

  warn(message: string, ...args: any[]): void {
    if (LOG_LEVELS[this.getEffectiveLevel()] <= LOG_LEVELS.warn) {
      console.warn(this.formatMessage(message), ...args)
    }
  }

  error(message: string, ...args: any[]): void {
    if (LOG_LEVELS[this.getEffectiveLevel()] <= LOG_LEVELS.error) {
      console.error(this.formatMessage(message), ...args)
    }
  }
}

export function createLogger(queueName?: string): Logger {
  return new Logger(queueName)
}

export const logger: Logger = new Logger()
