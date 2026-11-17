/*
 * Exports:
 * - maskUrlCredentials: replace URL userinfo (`https://user:token@host`) with `***` so git output is safe to surface.
 */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu;

export function maskUrlCredentials(text: string) {
  return text.replace(URL_USERINFO, "$1***@");
}
