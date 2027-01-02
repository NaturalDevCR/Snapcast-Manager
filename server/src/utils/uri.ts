/**
 * `decodeURIComponent` that returns its input when the text is not valid
 * percent-encoding. Stream names in snapserver.conf may be typed by hand
 * ("100% Jazz"), and a throw there blocked reading or saving the whole file.
 */
export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
