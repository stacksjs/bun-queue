/* eslint-disable no-console */
import type { LogEntry, LogFormat, LogLevel, LogSink } from './types'
import { config } from './config'

const LOG_LEVELS: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  silent: 4,
}

function normalizeLogLevel(raw: unknown): LogLevel {
  if (typeof raw === 'string' && Object.hasOwn(LOG_LEVELS, raw)) {
    return raw as LogLevel
  }
  return 'info'
}

export class Logger {
  private explicitLevel: LogLevel | null = null
  private explicitFormat: LogFormat | null = null
  private explicitSink: LogSink | null = null
  private readonly context?: Record<string, unknown>
  private queueName?: string

  constructor(queueName?: string, context?: Record<string, unknown>) {
    this.queueName = queueName
    this.context = context
  }

  setLevel(level: LogLevel): void {
    this.explicitLevel = normalizeLogLevel(level)
  }

  setFormat(format: LogFormat): void {
    this.explicitFormat = format
  }

  setSink(sink: LogSink | null): void {
    this.explicitSink = sink
  }

  child(extraContext: Record<string, unknown>): Logger {
    const child = new Logger(this.queueName, { ...this.context, ...extraContext })
    if (this.explicitLevel) child.setLevel(this.explicitLevel)
    if (this.explicitFormat) child.setFormat(this.explicitFormat)
    if (this.explicitSink) child.setSink(this.explicitSink)
    return child
  }

  private getEffectiveLevel(): LogLevel {
    if (this.explicitLevel) return this.explicitLevel
    const configured = normalizeLogLevel(config.logLevel || 'info')
    if (config.verbose === false) {
      // Never make `verbose: false` MORE verbose than `error` or `silent`
      return LOG_LEVELS[configured] > LOG_LEVELS.warn ? configured : 'warn'
    }
    return configured
  }

  private getEffectiveFormat(): LogFormat {
    return this.explicitFormat ?? config.logFormat ?? 'text'
  }

  private getEffectiveSink(): LogSink | undefined {
    return this.explicitSink ?? config.logSink
  }

  private emit(level: Exclude<LogLevel, 'silent'>, message: string, args: any[]): void {
    if (LOG_LEVELS[this.getEffectiveLevel()] > LOG_LEVELS[level]) return

    const timestamp = new Date().toISOString()
    const scope = this.queueName ? `queue:${this.queueName}` : 'queue'
    const entry: LogEntry = {
      timestamp,
      level,
      scope,
      message,
      ...(this.context ? { context: this.context } : {}),
      ...(args.length > 0 ? { args } : {}),
    }

    const sink = this.getEffectiveSink()
    if (sink) {
      sink(entry)
      return
    }

    const consoleMethod = level === 'debug'
      ? console.debug
      : level === 'info'
        ? console.info
        : level === 'warn'
          ? console.warn
          : console.error

    if (this.getEffectiveFormat() === 'json') {
      try {
        consoleMethod(JSON.stringify(entry))
      }
      catch {
        consoleMethod(JSON.stringify({ timestamp, level, scope, message }))
      }
      return
    }

    const ctxStr = this.context && Object.keys(this.context).length > 0
      ? ` ${JSON.stringify(this.context)}`
      : ''
    const formatted = `${timestamp} [${level.toUpperCase()}] [${scope}] ${message}${ctxStr}`
    if (args.length > 0) {
      consoleMethod(formatted, ...args)
    }
    else {
      consoleMethod(formatted)
    }
  }

  debug(message: string, ...args: any[]): void {
    this.emit('debug', message, args)
  }

  info(message: string, ...args: any[]): void {
    this.emit('info', message, args)
  }

  warn(message: string, ...args: any[]): void {
    this.emit('warn', message, args)
  }

  error(message: string, ...args: any[]): void {
    this.emit('error', message, args)
  }
}

export function createLogger(queueName?: string, context?: Record<string, unknown>): Logger {
  return new Logger(queueName, context)
}

export const logger: Logger = new Logger()
