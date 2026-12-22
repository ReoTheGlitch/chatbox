import { expect, test } from 'vitest'
import i18n from './index'

test('texts with a colon are shown whole', () => {
  const t = i18n.getFixedT('en')
  expect(t('Ready. Address: {{address}}', { address: '192.168.1.5:41789' })).toBe('Ready. Address: 192.168.1.5:41789')
  expect(t('Not translated: {{name}}', { name: 'x' })).toBe('Not translated: x')
})
