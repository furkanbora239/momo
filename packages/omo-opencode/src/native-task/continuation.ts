export class NativeContinuationDenied extends Error {}

export class NativeSubmissionUnconfirmed extends Error {}

export const nativeModelAdmissionMarker = "momo managed model admission denied: "

export function nativeModelAdmissionDenial(message: string): string | undefined {
  const index = message.indexOf(nativeModelAdmissionMarker)
  return index < 0 ? undefined : message.slice(index + nativeModelAdmissionMarker.length, index + nativeModelAdmissionMarker.length + 1024)
}
