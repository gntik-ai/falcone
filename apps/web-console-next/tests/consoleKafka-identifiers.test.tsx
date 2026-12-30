import { render } from '@testing-library/react'
import { expect, test } from 'vitest'
import i18n from '../src/i18n'
import { Detail } from '../src/pages/consoleKafka/views'
import type { KafkaTopicDetail } from '../src/pages/consoleKafka/types'
import en from '../src/locales/en/pages.console-kafka-page.json'

test('Kafka Detail preserves API identifiers exactly while keeping readable cleanup policy labels', async () => {
  await i18n.changeLanguage('en')
  const data: KafkaTopicDetail = {
    topicName: 'ux-audit-Topic',
    physicalTopicName: 'evt.workspace_aB12.ux-audit-Topic',
    channelPrefix: 'evt.workspace_aB12.',
    resourceId: 'res_topic_aB12-cD34',
    cleanupPolicy: 'compact_and_delete'
  }

  const { container } = render(<Detail data={data} />)
  const displayed = Object.fromEntries(
    Array.from(container.querySelectorAll('dt')).map((label) => [
      label.textContent,
      label.nextElementSibling?.textContent
    ])
  )

  expect(displayed[en.cleanupPolicyDetail]).toBe(en.compactDelete)
  expect(displayed).toMatchObject({
    [en.topicName]: data.topicName,
    [en.physicalTopicName]: data.physicalTopicName,
    [en.channelPrefix]: data.channelPrefix,
    [en.resourceId]: data.resourceId
  })
})
