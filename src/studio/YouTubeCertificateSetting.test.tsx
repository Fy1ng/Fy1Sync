import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { apiClient } from '../app/apiClient'
import { YouTubeCertificateSetting } from './YouTubeCertificateSetting'

afterEach(() => vi.restoreAllMocks())

it('shows the saved CA, keeps it on picker cancellation or error, and confirms removal', async () => {
  const request = vi.spyOn(apiClient, 'youtubeCertificate')
    .mockResolvedValueOnce({ ok: true, value: { subject: null } })
    .mockResolvedValueOnce({ ok: true, value: { subject: 'CN=Test CA' } })
    .mockResolvedValueOnce({ ok: true, value: { subject: 'CN=Test CA' } })
    .mockResolvedValueOnce({ ok: false, code: 'certificate-error', message: '无效的 CA 证书' })
    .mockResolvedValueOnce({ ok: true, value: { subject: null } })
  render(<YouTubeCertificateSetting />)
  await screen.findByText('未配置')
  fireEvent.click(screen.getByRole('button', { name: '选择证书' }))
  await screen.findByText('CN=Test CA')
  fireEvent.click(screen.getByRole('button', { name: '更换证书' }))
  await vi.waitFor(() => expect(screen.getByRole('button', { name: '更换证书' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: '更换证书' }))
  await screen.findByText('无效的 CA 证书')
  expect(screen.getByText('CN=Test CA')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '移除证书' }))
  fireEvent.click(screen.getByRole('button', { name: '确认移除' }))
  await screen.findByText('未配置')
  expect(request.mock.calls.map(([action]) => action)).toEqual(['get', 'choose', 'choose', 'choose', 'remove'])
})
