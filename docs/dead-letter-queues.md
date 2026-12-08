---
title: Dead Letter Queues
description: Handle permanently failed jobs with dead letter queues.
---

# Dead Letter Queues

Dead letter queues (DLQs) capture jobs that have exhausted all retry attempts so you can inspect, alert on, or republish them later.

## Configuration Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | false | Enable dead letter queue |
| `queueSuffix` | string | '-dead-letter' | Suffix for DLQ name |
| `maxRetries` | number | 3 | Move to DLQ after this many failures |
| `processFailed` | boolean | false | Automatically process failed jobs |
| `removeFromOriginalQueue` | boolean | true | Remove from failed list when moving to DLQ |

## Practical Examples

### Email Processing with DLQ

```typescript
const emailQueue = new Queue('emails', {
  defaultDeadLetterOptions: {
    enabled: true,
    maxRetries: 3
  }
})

emailQueue.process(5, async (job) => {
  const { to, subject, body } = job.data

  const result = await sendEmail(to, subject, body)

  if (!result.success) {
    throw new Error(`Failed to send email: ${result.error}`)
  }

  return { sent: true }
})

// Monitor dead letter queue
setInterval(async () => {
  const dlqJobs = await emailQueue.getDeadLetterJobs()

  if (dlqJobs.length > 0) {
    console.log(`${dlqJobs.length} emails in dead letter queue`)

    // Notify admins if too many failures
    if (dlqJobs.length > 10) {
      await notifyAdmins('High number of email failures')
    }
  }
}, 60000)
```

### Payment Processing with Review

```typescript
const paymentQueue = new Queue('payments', {
  defaultDeadLetterOptions: {
    enabled: true,
    maxRetries: 5,
    queueSuffix: '-review'
  }
})

// Process DLQ jobs with manual review
async function reviewFailedPayments() {
  const failedPayments = await paymentQueue.getDeadLetterJobs()

  for (const job of failedPayments) {
    const review = await manualReview(job.data)

    if (review.approved) {
      // Fix the issue and reprocess
      await paymentQueue.republishDeadLetterJob(job.id, {
        resetRetries: true
      })
    } else {
      // Mark as permanently failed
      await paymentQueue.removeDeadLetterJob(job.id)
      await logPermanentFailure(job)
    }
  }
}
```

### Batch Reprocessing

```typescript
async function reprocessAllDLQJobs() {
  const dlqJobs = await queue.getDeadLetterJobs()

  let success = 0
  let failed = 0

  for (const job of dlqJobs) {
    try {
      await queue.republishDeadLetterJob(job.id, {
        resetRetries: true
      })
      success++
    } catch (error) {
      console.error(`Failed to republish ${job.id}:`, error)
      failed++
    }
  }

  console.log(`Reprocessed: ${success} success, ${failed} failed`)
}
```
