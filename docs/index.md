---
title: bun-queue - High-Performance Job Queue for Bun
description: Fast, reliable, and type-safe job queue for Bun with Redis, Valkey, Dragonfly, SQLite, and in-memory drivers.
layout: home

hero:
  name: "bun-queue"
  text: "High-Performance Job Queue for Bun"
  tagline: "Fast, reliable, and type-safe job queue for Redis, Valkey, Dragonfly, SQLite, and in-memory — inspired by Laravel and BullMQ."
  image: /images/logo-white.png
  actions:
    - theme: brand
      text: Get Started
      link: /guide/getting-started
    - theme: alt
      text: View on GitHub
      link: https://github.com/stacksjs/bun-queue

features:
  - title: "5 Storage Drivers"
    icon: "🔄"
    details: "Run on Redis, Valkey, Dragonfly, local SQLite (database), or zero-infrastructure in-memory with full atomic Lua parity."
  - title: "Priority Queues & Flows"
    icon: "⬆️"
    details: "Process jobs in priority order and orchestrate parent-child dependency trees with FlowProducer."
  - title: "DST-Aware Cron Jobs"
    icon: "⏰"
    details: "Schedule recurring jobs with standard cron expressions, IANA timezones, DST handling, and execution limits."
  - title: "Dead Letter & Guardrails"
    icon: "📮"
    details: "TTL deduplication, job expiration deadlines, maxQueueSize backpressure, cooperative cancellation, and Dead Letter Queues."
  - title: "Rate Limiting & Middleware"
    icon: "🚦"
    details: "Built-in sliding-window rate limiting, circuit breakers, overlapping locks, and composable job middleware."
  - title: "Observability & Scaling"
    icon: "📈"
    details: "OpenTelemetry hooks with W3C traceparent propagation, Prometheus metrics, real-time Dashboard, and leader election."
---
