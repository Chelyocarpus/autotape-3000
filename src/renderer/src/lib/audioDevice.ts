import { AUTO_DEVICE_ID, PLAYER_DEVICE_ID, PLAYER_DEVICE_NAME, isLoopbackDevice } from '../../../shared/audioDevice'
import type { AudioDevice } from '../types'

export { AUTO_DEVICE_ID, PLAYER_DEVICE_ID, PLAYER_DEVICE_NAME, isLoopbackDevice }

/**
 * A real loopback device (virtual cable / Stereo Mix). The "Automatic" entry is excluded even
 * though its label may mention one — it is a choice, not a device, and counting it would hide
 * the "no virtual cable found" warning.
 */
export function isRecommendedDevice(device: AudioDevice): boolean {
  return device.id !== AUTO_DEVICE_ID && isLoopbackDevice(device.name)
}
