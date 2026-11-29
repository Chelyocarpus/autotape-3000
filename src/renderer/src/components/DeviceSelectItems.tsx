import { SelectItem } from './ui/select'
import { AUTO_DEVICE_ID, isRecommendedDevice } from '../lib/audioDevice'
import type { AudioDevice } from '../types'

/**
 * Grouped `SelectItem` children for an audio-device picker — the "Automatic" choice first, then
 * recommended (loopback/virtual-cable) devices under a "Recommended" header, then
 * everything else. Shared between the first-run wizard and Settings, which
 * both point at the same device list; render inside a `<SelectContent>`.
 */
export function DeviceSelectItems({ devices }: { devices: AudioDevice[] }) {
  const autoDevice = devices.find((d) => d.id === AUTO_DEVICE_ID)
  const loopbackDevices = devices.filter(isRecommendedDevice)
  const otherDevices = devices.filter((d) => d.id !== AUTO_DEVICE_ID && !isRecommendedDevice(d))

  return (
    <>
      {autoDevice && <SelectItem value={autoDevice.id}>{autoDevice.name}</SelectItem>}
      {loopbackDevices.length > 0 && (
        <>
          <div className="px-2 py-1.5 text-[11px] font-semibold tracking-wider text-amber-500 uppercase">
            Recommended
          </div>
          {loopbackDevices.map((d) => (
            <SelectItem key={d.id} value={d.id}>
              {d.name}
            </SelectItem>
          ))}
          {otherDevices.length > 0 && (
            <div className="px-2 py-1.5 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase mt-1">
              Other devices
            </div>
          )}
        </>
      )}
      {otherDevices.map((d) => (
        <SelectItem key={d.id} value={d.id}>
          {d.name}
        </SelectItem>
      ))}
    </>
  )
}
