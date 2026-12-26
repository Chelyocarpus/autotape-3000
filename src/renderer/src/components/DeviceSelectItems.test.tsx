import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Select, SelectContent, SelectTrigger, SelectValue } from './ui/select'
import { DeviceSelectItems } from './DeviceSelectItems'
import type { AudioDevice } from '../types'

function renderItems(devices: AudioDevice[]) {
  render(
    <Select defaultOpen>
      <SelectTrigger>
        <SelectValue placeholder="Select a device…" />
      </SelectTrigger>
      <SelectContent>
        <DeviceSelectItems devices={devices} />
      </SelectContent>
    </Select>
  )
}

const cable: AudioDevice = { id: '1', name: 'VB-Audio Virtual Cable' }
const mic: AudioDevice = { id: '2', name: 'Microphone (Realtek)' }
const speakers: AudioDevice = { id: '3', name: 'Speakers (Realtek)' }

describe('DeviceSelectItems', () => {
  it('groups loopback devices under "Virtual cables and Stereo Mix" and the rest under "Other devices"', () => {
    renderItems([mic, cable, speakers])

    expect(screen.getByText('Virtual cables and Stereo Mix')).toBeInTheDocument()
    expect(screen.getByText('Other devices')).toBeInTheDocument()
    expect(screen.getByText('VB-Audio Virtual Cable')).toBeInTheDocument()
    expect(screen.getByText('Microphone (Realtek)')).toBeInTheDocument()
    expect(screen.getByText('Speakers (Realtek)')).toBeInTheDocument()
  })

  it('still labels the group "Virtual cables and Stereo Mix" but omits "Other devices" when every device is a loopback device', () => {
    renderItems([cable])

    expect(screen.getByText('Virtual cables and Stereo Mix')).toBeInTheDocument()
    expect(screen.queryByText('Other devices')).not.toBeInTheDocument()
    expect(screen.getByText('VB-Audio Virtual Cable')).toBeInTheDocument()
  })

  it('lists the player itself before everything else, under no header', () => {
    renderItems([mic, { id: 'default', name: 'Automatic' }, { id: 'player', name: 'Music player only' }])
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Music player only', 'Automatic', 'Microphone (Realtek)'])
    expect(screen.queryByText('Virtual cables and Stereo Mix')).not.toBeInTheDocument()
  })

  it('lists "Automatic" first and never counts it as a recommended loopback device', () => {
    // The label names the device it resolves to, which may itself match a loopback hint.
    const auto: AudioDevice = { id: 'default', name: 'Automatic: Stereo Mix (Realtek)' }
    renderItems([auto, mic])

    const options = screen.getAllByRole('option').map((o) => o.textContent)
    expect(options[0]).toBe('Automatic: Stereo Mix (Realtek)')
    expect(screen.queryByText('Virtual cables and Stereo Mix')).not.toBeInTheDocument()
    expect(screen.getByText('Microphone (Realtek)')).toBeInTheDocument()
  })

  it('omits the "Virtual cables and Stereo Mix" header entirely when no loopback device is present', () => {
    renderItems([mic, speakers])

    expect(screen.queryByText('Virtual cables and Stereo Mix')).not.toBeInTheDocument()
    expect(screen.queryByText('Other devices')).not.toBeInTheDocument()
    expect(screen.getByText('Microphone (Realtek)')).toBeInTheDocument()
    expect(screen.getByText('Speakers (Realtek)')).toBeInTheDocument()
  })
})
